// packages/client/src/components/PuzzleCanvas.tsx
import { useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import type { ServerToClientEvents, ClientToServerEvents } from '@mp-puzzler/shared';
import { Game } from '../game/Game';
import { api } from '../lib/api';

interface Props {
  gameSlug: string;
}

export function PuzzleCanvas({ gameSlug }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gameRef = useRef<Game | null>(null);
  const socketRef = useRef<Socket<ServerToClientEvents, ClientToServerEvents> | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;

    const canvas = canvasRef.current;
    const game = new Game();
    gameRef.current = game;
    let cancelled = false;

    async function loadGameData(retryCount = 0): Promise<boolean> {
      try {
        const [gameData, stencil, state] = await Promise.all([
          api.games.get(gameSlug),
          api.games.getStencil(gameSlug),
          api.games.getState(gameSlug),
        ]);
        if (cancelled) return false;

        await game.loadPuzzle(gameData.imageUrl, stencil, state);
        if (cancelled) return false;
        return true;
      } catch (err) {
        if (cancelled) return false;
        console.error('[puzzle] Failed to load puzzle:', err);
        if (retryCount < 3) {
          const delay = Math.min(1000 * Math.pow(2, retryCount), 4000);
          console.log(`[puzzle] Retrying in ${delay}ms (attempt ${retryCount + 1}/3)...`);
          await new Promise(resolve => setTimeout(resolve, delay));
          if (cancelled) return false;
          return loadGameData(retryCount + 1);
        }
        console.error('[puzzle] Failed to load puzzle after 3 retries');
        return false;
      }
    }

    async function init() {
      try {
        await game.init(canvas);
      } catch (err) {
        console.error('[puzzle] Failed to initialize PixiJS:', err);
        return;
      }
      if (cancelled) return;

      const loaded = await loadGameData();
      if (!loaded) return;

      // Connect socket
      const token = localStorage.getItem('token');
      const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io({
        auth: { token, gameSlug },
      });
      socketRef.current = socket;

      // Setup game handlers
      game.setHandlers({
        onPieceGrab: (pieceIndex) => {
          socket.emit('piece:grab', { pieceIndex });
        },
        onPieceMove: (pieceIndex, x, y) => {
          socket.emit('piece:move', { pieceIndex, x, y });
        },
        onPieceDrop: (pieceIndex, x, y, rotation, inPanel) => {
          socket.emit('piece:drop', { pieceIndex, x, y, rotation, inPanel }, (response) => {
            if (response.error) {
              console.error('[drop] Error:', response.error);
              return;
            }

            // Apply snap correction
            if (response.snapped) {
              if (response.x !== undefined || response.y !== undefined || response.rotation !== undefined) {
                const correctedX = response.x ?? x;
                const correctedY = response.y ?? y;
                const correctedRotation = response.rotation ?? rotation;

                game.updatePiecePosition(pieceIndex, correctedX, correctedY);
                game.updatePieceRotation(pieceIndex, correctedRotation);

                console.log('[snap] Applied correction:', {
                  original: { x, y, rotation },
                  corrected: { x: correctedX, y: correctedY, rotation: correctedRotation },
                });
              }

              // Update lock group for local player
              if (response.lockGroup) {
                game.updateLockGroupFromServer(response.lockGroup);
              }
            }
          });
        },
        onPieceRotate: (pieceIndex, rotation) => {
          socket.emit('piece:rotate', { pieceIndex, rotation });
        },
      });

      // Handle socket events
      socket.on('piece:grabbed', ({ pieceIndex, lockGroup, byPlayer }) => {
        game.updateLockGroupFromServer(lockGroup);
      });

      socket.on('piece:moved', ({ pieceIndex, x, y }) => {
        game.updatePiecePosition(pieceIndex, x, y);
      });

      socket.on('piece:rotated', ({ pieceIndex, rotation }) => {
        game.updatePieceRotation(pieceIndex, rotation);
      });

      socket.on('piece:dropped', ({ pieceIndex, x, y, rotation, snapped, newLockGroup, inPanel, panelOrder }) => {
        game.updatePiecePosition(pieceIndex, x, y);
        game.updatePieceRotation(pieceIndex, rotation);
        game.updatePieceContainer(pieceIndex, inPanel, panelOrder);

        if (snapped && newLockGroup) {
          game.updateLockGroupFromServer(newLockGroup);
        }
      });

      socket.on('piece:snapped', ({ edges, lockGroup }) => {
        game.updateLockGroupFromServer(lockGroup);
      });

      // Handle cursor presence events
      socket.on('player:joined', ({ id, displayName }) => {
        game.addCursor(id, displayName);
      });

      socket.on('player:left', ({ playerId }) => {
        game.removeCursor(playerId);
      });

      socket.on('cursor:moved', ({ playerId, displayName, x, y }) => {
        if (!game.cursors.has(playerId)) {
          game.addCursor(playerId, displayName);
        }
        game.updateCursor(playerId, x, y);
      });

      // Broadcast local cursor position in board space
      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;

        // Convert to board space (returns null if in tray)
        const boardPos = game.getLocalCursorBoardPosition(screenX, screenY);
        if (boardPos) {
          socket.emit('cursor:move', { x: boardPos.x, y: boardPos.y });
        }
      });
    }

    init();

    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
      gameRef.current?.destroy();
    };
  }, [gameSlug]);

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: '100%', display: 'block' }}
      />
      <button
        onClick={() => gameRef.current?.shuffleTray()}
        style={{
          position: 'absolute',
          bottom: 92,
          left: 8,
          padding: '4px 10px',
          fontSize: '13px',
          background: 'rgba(255,255,255,0.12)',
          color: '#ccc',
          border: '1px solid rgba(255,255,255,0.2)',
          borderRadius: '4px',
          cursor: 'pointer',
          zIndex: 10,
        }}
        title="Shuffle tray pieces"
      >
        ⟳ Shuffle
      </button>
    </div>
  );
}
