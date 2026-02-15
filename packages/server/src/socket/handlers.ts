// packages/server/src/socket/handlers.ts
import { Server, Socket } from 'socket.io';
import type { ServerToClientEvents, ClientToServerEvents, Stencil } from '@mp-puzzler/shared';
import { getSessionFromToken } from '../services/auth.js';
import { checkSnapGroup } from '../services/snap.js';
import { prisma } from '../lib/prisma.js';

/**
 * Compute positions for all pieces in a lock group based on one anchor piece's position.
 * Uses centroid offsets (sprite positions use anchor 0.5 = centroid), rotated by anchor's rotation.
 */
function computeGroupPositions(
  stencil: Stencil,
  anchorIndex: number,
  anchorX: number,
  anchorY: number,
  anchorRotation: number,
  groupIndices: number[]
): { pieceIndex: number; x: number; y: number; rotation: number }[] {
  const anchorCentroid = stencil.pieces[anchorIndex].centroid;
  const cos = Math.cos(anchorRotation);
  const sin = Math.sin(anchorRotation);

  return groupIndices.map((idx) => {
    if (idx === anchorIndex) {
      return { pieceIndex: idx, x: anchorX, y: anchorY, rotation: anchorRotation };
    }
    const pieceCentroid = stencil.pieces[idx].centroid;
    const dx = pieceCentroid.x - anchorCentroid.x;
    const dy = pieceCentroid.y - anchorCentroid.y;
    const rotatedDx = dx * cos - dy * sin;
    const rotatedDy = dx * sin + dy * cos;
    return {
      pieceIndex: idx,
      x: anchorX + rotatedDx,
      y: anchorY + rotatedDy,
      rotation: anchorRotation,
    };
  });
}

// Track piece ownership: gameId -> pieceIndex -> sessionId
const pieceOwners = new Map<string, Map<number, string>>();

// Track connected players: gameId -> Set<sessionId>
const gamePlayers = new Map<string, Set<string>>();

// Export function to get player count for a game
export function getGamePlayerCount(gameId: string): number {
  return gamePlayers.get(gameId)?.size ?? 0;
}

// Track player socket mapping: sessionId -> socket
const playerSockets = new Map<string, Socket>();

export function registerSocketHandlers(
  io: Server<ClientToServerEvents, ServerToClientEvents>
) {
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    const gameSlug = socket.handshake.auth.gameSlug;

    if (!token || !gameSlug) {
      return next(new Error('Missing auth token or game slug'));
    }

    const session = await getSessionFromToken(token);
    if (!session) {
      return next(new Error('Invalid token'));
    }

    // Find game
    const game = await prisma.game.findUnique({ where: { urlSlug: gameSlug } });
    if (!game) {
      return next(new Error('Game not found'));
    }

    socket.data.sessionId = session.id;
    socket.data.displayName = session.displayName;
    socket.data.gameId = game.id;
    socket.data.gameSlug = gameSlug;

    next();
  });

  io.on('connection', (socket) => {
    const { sessionId, displayName, gameId, gameSlug } = socket.data;

    // Join game room
    socket.join(`game:${gameSlug}`);

    // Track player
    if (!gamePlayers.has(gameId)) {
      gamePlayers.set(gameId, new Set());
    }
    gamePlayers.get(gameId)!.add(sessionId);
    playerSockets.set(sessionId, socket);

    // Initialize piece owners map for game
    if (!pieceOwners.has(gameId)) {
      pieceOwners.set(gameId, new Map());
    }

    // Broadcast player joined
    socket.to(`game:${gameSlug}`).emit('player:joined', {
      id: sessionId,
      displayName,
      isAdmin: false, // Will be set properly via REST API
    });

    // Handle piece grab
    socket.on('piece:grab', async ({ pieceIndex }) => {
      const owners = pieceOwners.get(gameId)!;

      // Get lock group for this piece
      const pieceState = await prisma.pieceState.findFirst({
        where: { gameId, pieceIndex },
      });
      const lockGroup = pieceState?.lockGroup;

      // Get all pieces in lock group
      let lockGroupPieces: number[] = [pieceIndex];
      if (lockGroup !== null && lockGroup !== undefined) {
        const groupPieces = await prisma.pieceState.findMany({
          where: { gameId, lockGroup },
        });
        lockGroupPieces = groupPieces.map((p) => p.pieceIndex);
      }

      // Check if any piece in group is owned
      const groupOwner = lockGroupPieces.find((idx) => owners.has(idx));
      if (groupOwner !== undefined && owners.get(groupOwner) !== sessionId) {
        socket.emit('piece:grab:denied', {
          pieceIndex,
          heldBy: owners.get(groupOwner)!,
        });
        return;
      }

      // Claim all pieces in group
      lockGroupPieces.forEach((idx) => owners.set(idx, sessionId));

      socket.to(`game:${gameSlug}`).emit('piece:grabbed', {
        pieceIndex,
        lockGroup: lockGroupPieces,
        byPlayer: sessionId,
      });
    });

    // Handle piece move
    socket.on('piece:move', ({ pieceIndex, x, y, groupPositions }) => {
      socket.to(`game:${gameSlug}`).emit('piece:moved', {
        pieceIndex,
        x,
        y,
        byPlayer: sessionId,
        groupPositions,
      });
    });

    // Handle piece rotate
    socket.on('piece:rotate', ({ pieceIndex, rotation }) => {
      socket.to(`game:${gameSlug}`).emit('piece:rotated', {
        pieceIndex,
        rotation,
        byPlayer: sessionId,
      });
    });

    // Handle piece drop
    socket.on('piece:drop', async ({ pieceIndex, x, y, rotation, inPanel }, callback) => {
      const owners = pieceOwners.get(gameId)!;

      // Verify ownership
      if (owners.get(pieceIndex) !== sessionId) {
        callback({ error: 'not_owner' });
        return;
      }

      // Get piece and its lock group
      const pieceState = await prisma.pieceState.findFirst({
        where: { gameId, pieceIndex },
      });

      // Get all pieces in lock group
      let lockGroupPieces: number[] = [pieceIndex];
      if (pieceState?.lockGroup !== null && pieceState?.lockGroup !== undefined) {
        const groupPieces = await prisma.pieceState.findMany({
          where: { gameId, lockGroup: pieceState.lockGroup },
        });
        lockGroupPieces = groupPieces.map((p) => p.pieceIndex);
      }

      // Release ownership
      lockGroupPieces.forEach((idx) => owners.delete(idx));

      let finalX = x;
      let finalY = y;
      let finalRotation = rotation;
      let snapResult: { snapped: boolean; snappedEdges: string[]; newLockGroup: number[] } = { snapped: false, snappedEdges: [], newLockGroup: [] };

      // Only check snap if NOT in panel
      if (!inPanel) {
        // Build positions for all group members
        const gameWithPuzzle = await prisma.game.findUnique({
          where: { id: gameId },
          include: { puzzle: true },
        });
        const groupPositionsMap = new Map<number, { x: number; y: number }>();
        groupPositionsMap.set(pieceIndex, { x, y });

        if (gameWithPuzzle && lockGroupPieces.length > 1) {
          const stencil = gameWithPuzzle.puzzle.stencilData as unknown as Stencil;
          const positions = computeGroupPositions(stencil, pieceIndex, x, y, rotation, lockGroupPieces);
          for (const pos of positions) {
            groupPositionsMap.set(pos.pieceIndex, { x: pos.x, y: pos.y });
          }
        }

        const result = await checkSnapGroup(gameId, pieceIndex, x, y, rotation, groupPositionsMap);
        snapResult = result;
        finalX = result.newPosition.x;
        finalY = result.newPosition.y;
        finalRotation = result.newRotation;
      }

      // Calculate panel order if in panel
      let panelOrder: number | null = null;
      if (inPanel) {
        // Get max panel order and increment
        const maxOrder = await prisma.pieceState.aggregate({
          where: { gameId, inPanel: true },
          _max: { panelOrder: true },
        });
        panelOrder = (maxOrder._max.panelOrder ?? -1) + 1;
      }

      // Compute group positions for all lock group members
      let groupPositions: { pieceIndex: number; x: number; y: number; rotation: number }[] | undefined;

      // Get the lock group AFTER snap (snap may have merged groups)
      const finalLockGroupPieces = snapResult.snapped ? snapResult.newLockGroup : lockGroupPieces;

      if (finalLockGroupPieces.length > 1 && !inPanel) {
        // Load stencil to compute positions
        const gameWithPuzzle = await prisma.game.findUnique({
          where: { id: gameId },
          include: { puzzle: true },
        });
        if (gameWithPuzzle) {
          const stencil = gameWithPuzzle.puzzle.stencilData as unknown as Stencil;
          groupPositions = computeGroupPositions(stencil, pieceIndex, finalX, finalY, finalRotation, finalLockGroupPieces);

          // Batch update all group members in DB
          await Promise.all(
            groupPositions.map((pos) =>
              prisma.pieceState.update({
                where: { gameId_pieceIndex: { gameId, pieceIndex: pos.pieceIndex } },
                data: { x: pos.x, y: pos.y, rotation: pos.rotation, inPanel, panelOrder: pos.pieceIndex === pieceIndex ? panelOrder : null },
              })
            )
          );
        }
      } else {
        // Single piece or in panel — just save the grabbed piece
        await prisma.pieceState.update({
          where: { gameId_pieceIndex: { gameId, pieceIndex } },
          data: {
            x: finalX,
            y: finalY,
            rotation: finalRotation,
            inPanel,
            panelOrder,
          },
        });
      }

      callback({
        x: finalX,
        y: finalY,
        rotation: finalRotation,
        snapped: snapResult.snapped,
        edges: snapResult.snappedEdges,
        lockGroup: finalLockGroupPieces.length > 1 ? finalLockGroupPieces : undefined,
        groupPositions,
      });

      socket.to(`game:${gameSlug}`).emit('piece:dropped', {
        pieceIndex,
        x: finalX,
        y: finalY,
        rotation: finalRotation,
        snapped: snapResult.snapped,
        newLockGroup: finalLockGroupPieces.length > 1 ? finalLockGroupPieces : null,
        inPanel,
        panelOrder,
        groupPositions,
      });

      if (snapResult.snapped) {
        socket.to(`game:${gameSlug}`).emit('piece:snapped', {
          edges: snapResult.snappedEdges,
          lockGroup: snapResult.newLockGroup,
        });
      }

      // Check for game completion
      const unsolvedEdges = await prisma.edgeState.count({
        where: { gameId, solved: false },
      });

      if (unsolvedEdges === 0) {
        await prisma.game.update({
          where: { id: gameId },
          data: { status: 'completed', completedAt: new Date() },
        });

        io.to(`game:${gameSlug}`).emit('game:completed', {
          completedAt: new Date().toISOString(),
        });
      }
    });

    // Handle cursor move
    socket.on('cursor:move', ({ x, y }) => {
      socket.to(`game:${gameSlug}`).emit('cursor:moved', {
        playerId: sessionId,
        displayName,
        x,
        y,
      });
    });

    // Handle reaction
    socket.on('reaction:send', ({ emoji, x, y }) => {
      socket.to(`game:${gameSlug}`).emit('reaction:received', {
        playerId: sessionId,
        emoji,
        x,
        y,
      });
    });

    // Handle tray shuffle
    socket.on('tray:shuffle', async ({ order }) => {
      // Update panelOrder in DB for each piece in the new order
      await Promise.all(
        order.map((pieceIndex, idx) =>
          prisma.pieceState.update({
            where: { gameId_pieceIndex: { gameId, pieceIndex } },
            data: { panelOrder: idx },
          })
        )
      );

      socket.to(`game:${gameSlug}`).emit('tray:shuffled', {
        order,
        byPlayer: sessionId,
      });
    });

    // Handle disconnect
    socket.on('disconnect', () => {
      // Release all pieces owned by this player
      const owners = pieceOwners.get(gameId);
      if (owners) {
        for (const [idx, owner] of owners) {
          if (owner === sessionId) {
            owners.delete(idx);
          }
        }
      }

      // Remove from tracking
      gamePlayers.get(gameId)?.delete(sessionId);
      playerSockets.delete(sessionId);

      socket.to(`game:${gameSlug}`).emit('player:left', { playerId: sessionId });
    });
  });
}
