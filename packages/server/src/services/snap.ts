// packages/server/src/services/snap.ts
import type { Stencil } from '@mp-puzzler/shared';
import { prisma } from '../lib/prisma.js';

const POSITION_THRESHOLD = 0.1; // 10% of piece width
const ROTATION_THRESHOLD = Math.PI / 5; // ~36 degrees (10% of full rotation)

interface SnapResult {
  snapped: boolean;
  snappedEdges: string[];
  newPosition: { x: number; y: number };
  newRotation: number;
  newLockGroup: number[];
}

export async function checkSnap(
  gameId: string,
  pieceIndex: number,
  x: number,
  y: number,
  rotation: number
): Promise<SnapResult> {
  // Get game with stencil
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { puzzle: true },
  });

  if (!game) {
    return { snapped: false, snappedEdges: [], newPosition: { x, y }, newRotation: rotation, newLockGroup: [] };
  }

  const stencil = game.puzzle.stencilData as unknown as Stencil;
  const piece = stencil.pieces[pieceIndex];
  const pieceWidth = piece.bounds.w;
  const threshold = pieceWidth * POSITION_THRESHOLD;

  // Normalize rotation
  rotation = normalizeRotation(rotation);

  console.log(`[snap] Checking snap for piece ${pieceIndex} at (${x.toFixed(1)}, ${y.toFixed(1)}) rotation ${rotation.toFixed(3)}`);

  const snappedEdges: string[] = [];
  let newX = x;
  let newY = y;
  let newRotation = rotation;

  // Check each edge
  for (const edge of piece.edges) {
    const neighborState = await prisma.pieceState.findFirst({
      where: { gameId, pieceIndex: edge.neighborIndex },
    });

    if (!neighborState || neighborState.inPanel) {
      console.log(`[snap]   Edge ${edge.edgeId}: neighbor ${edge.neighborIndex} ${!neighborState ? 'not found' : 'in panel'}`);
      continue;
    }

    const neighborPiece = stencil.pieces[edge.neighborIndex];

    // Calculate expected position relative to neighbor
    // The offset from correctPosition assumes rotation = 0, so we need to rotate it
    // by the neighbor's actual rotation to get the expected offset in the current orientation
    const expectedDx = piece.correctPosition.x - neighborPiece.correctPosition.x;
    const expectedDy = piece.correctPosition.y - neighborPiece.correctPosition.y;

    // Rotate the expected offset by the neighbor's rotation
    const cos = Math.cos(neighborState.rotation);
    const sin = Math.sin(neighborState.rotation);
    const rotatedDx = expectedDx * cos - expectedDy * sin;
    const rotatedDy = expectedDx * sin + expectedDy * cos;

    const expectedX = neighborState.x + rotatedDx;
    const expectedY = neighborState.y + rotatedDy;

    // Check position distance
    const dx = x - expectedX;
    const dy = y - expectedY;
    const distance = Math.sqrt(dx * dx + dy * dy);

    // Check rotation difference (both pieces must be at same rotation to snap)
    const rotationDiff = Math.abs(normalizeRotation(rotation - neighborState.rotation));

    console.log(`[snap]   Edge ${edge.edgeId}:`);
    console.log(`[snap]     Neighbor at (${neighborState.x.toFixed(1)}, ${neighborState.y.toFixed(1)}) rotation ${neighborState.rotation.toFixed(3)}`);
    console.log(`[snap]     Base offset (${expectedDx.toFixed(1)}, ${expectedDy.toFixed(1)}) -> Rotated (${rotatedDx.toFixed(1)}, ${rotatedDy.toFixed(1)})`);
    console.log(`[snap]     Expected position (${expectedX.toFixed(1)}, ${expectedY.toFixed(1)})`);
    console.log(`[snap]     Distance ${distance.toFixed(1)} (threshold ${threshold.toFixed(1)})`);
    console.log(`[snap]     Rotation diff ${rotationDiff.toFixed(3)} (threshold ${ROTATION_THRESHOLD.toFixed(3)})`);

    // Pieces snap if they're close in position AND have matching rotations
    if (distance < threshold && rotationDiff < ROTATION_THRESHOLD) {
      // Snap!
      console.log(`[snap]     ✓ SNAPPED!`);
      snappedEdges.push(edge.edgeId);
      newX = expectedX;
      newY = expectedY;
      // Match the neighbor's rotation to ensure lock group has consistent rotation
      newRotation = neighborState.rotation;
    } else {
      console.log(`[snap]     ✗ No snap: ${distance >= threshold ? 'distance too far' : 'rotation too different'}`);
    }
  }

  // If snapped, merge lock groups
  let newLockGroup: number[] = [pieceIndex];

  if (snappedEdges.length > 0) {
    // Mark edges as solved
    for (const edgeId of snappedEdges) {
      const [a, b] = edgeId.split('-').map(Number);
      await prisma.edgeState.updateMany({
        where: {
          gameId,
          OR: [
            { pieceA: a, pieceB: b },
            { pieceA: b, pieceB: a },
          ],
        },
        data: { solved: true },
      });
    }

    // Find or create lock group
    const neighborStates = await prisma.pieceState.findMany({
      where: {
        gameId,
        pieceIndex: { in: piece.edges.map(e => e.neighborIndex) },
        lockGroup: { not: null },
      },
    });

    let lockGroupId: number;
    if (neighborStates.length > 0) {
      lockGroupId = neighborStates[0].lockGroup!;
    } else {
      // Create new lock group ID
      const maxGroup = await prisma.pieceState.aggregate({
        where: { gameId },
        _max: { lockGroup: true },
      });
      lockGroupId = (maxGroup._max.lockGroup || 0) + 1;
    }

    // Update this piece's lock group
    await prisma.pieceState.update({
      where: { gameId_pieceIndex: { gameId, pieceIndex } },
      data: { lockGroup: lockGroupId, x: newX, y: newY, rotation: newRotation },
    });

    // Get all pieces in lock group
    const groupPieces = await prisma.pieceState.findMany({
      where: { gameId, lockGroup: lockGroupId },
    });
    newLockGroup = groupPieces.map(p => p.pieceIndex);
  }

  console.log(`[snap] Result: ${snappedEdges.length > 0 ? `SNAPPED ${snappedEdges.length} edge(s)` : 'no snap'}`);
  if (snappedEdges.length > 0) {
    console.log(`[snap]   Lock group: [${newLockGroup.join(', ')}]`);
  }

  return {
    snapped: snappedEdges.length > 0,
    snappedEdges,
    newPosition: { x: newX, y: newY },
    newRotation,
    newLockGroup,
  };
}

function normalizeRotation(r: number): number {
  while (r < 0) r += Math.PI * 2;
  while (r >= Math.PI * 2) r -= Math.PI * 2;
  return r;
}
