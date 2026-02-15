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

/**
 * Check snap for all pieces in a lock group. Any member snapping triggers a merge.
 * groupPositions maps pieceIndex -> {x, y} for all members of the dropped group.
 */
export async function checkSnapGroup(
  gameId: string,
  anchorIndex: number,
  anchorX: number,
  anchorY: number,
  rotation: number,
  groupPositions: Map<number, { x: number; y: number }>
): Promise<SnapResult> {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { puzzle: true },
  });

  if (!game) {
    return { snapped: false, snappedEdges: [], newPosition: { x: anchorX, y: anchorY }, newRotation: rotation, newLockGroup: [] };
  }

  const stencil = game.puzzle.stencilData as unknown as Stencil;
  const anchorPiece = stencil.pieces[anchorIndex];
  const pieceWidth = anchorPiece.bounds.w;
  const threshold = pieceWidth * POSITION_THRESHOLD;

  rotation = normalizeRotation(rotation);

  // Get the current lock group to exclude from snap checks
  const currentPieceState = await prisma.pieceState.findFirst({
    where: { gameId, pieceIndex: anchorIndex },
  });
  const currentLockGroup = currentPieceState?.lockGroup;
  const groupIndices = new Set(groupPositions.keys());

  console.log(`[snap] Checking snap for group [${[...groupIndices].join(',')}] anchor=${anchorIndex}`);

  const snappedEdges: string[] = [];
  let snapDx = 0;
  let snapDy = 0;
  let snappedRotation = rotation;
  let foundSnap = false;

  // Check absolute snap for anchor piece
  {
    const absDistance = Math.sqrt(
      (anchorX - anchorPiece.centroid.x) ** 2 + (anchorY - anchorPiece.centroid.y) ** 2
    );
    const absRotDiff = angleDifference(rotation, anchorPiece.correctRotation);

    if (absDistance < threshold && absRotDiff < ROTATION_THRESHOLD) {
      console.log(`[snap]   ✓ ABSOLUTE SNAP on anchor piece ${anchorIndex}!`);
      snapDx = anchorPiece.centroid.x - anchorX;
      snapDy = anchorPiece.centroid.y - anchorY;
      snappedRotation = anchorPiece.correctRotation;
      foundSnap = true;

      // Mark edges between group members and correctly-placed neighbors
      for (const pi of groupIndices) {
        const piece = stencil.pieces[pi];
        for (const edge of piece.edges) {
          if (groupIndices.has(edge.neighborIndex)) continue;
          const neighborState = await prisma.pieceState.findFirst({
            where: { gameId, pieceIndex: edge.neighborIndex },
          });
          if (!neighborState || neighborState.inPanel) continue;
          const neighborPiece = stencil.pieces[edge.neighborIndex];
          const nDist = Math.sqrt(
            (neighborState.x - neighborPiece.centroid.x) ** 2 +
            (neighborState.y - neighborPiece.centroid.y) ** 2
          );
          const nRotDiff = angleDifference(neighborState.rotation, neighborPiece.correctRotation);
          if (nDist < threshold && nRotDiff < ROTATION_THRESHOLD) {
            snappedEdges.push(edge.edgeId);
          }
        }
      }
    }
  }

  // Check relative snap: iterate all edges of all group members against non-group neighbors
  if (!foundSnap) {
    for (const pi of groupIndices) {
      const piece = stencil.pieces[pi];
      const pos = groupPositions.get(pi)!;

      for (const edge of piece.edges) {
        if (groupIndices.has(edge.neighborIndex)) continue;

        const neighborState = await prisma.pieceState.findFirst({
          where: { gameId, pieceIndex: edge.neighborIndex },
        });
        if (!neighborState || neighborState.inPanel) continue;

        // Skip neighbors already in the same lock group
        if (currentLockGroup !== null && currentLockGroup !== undefined &&
            neighborState.lockGroup === currentLockGroup) {
          continue;
        }

        const neighborPiece = stencil.pieces[edge.neighborIndex];
        const expectedDx = piece.centroid.x - neighborPiece.centroid.x;
        const expectedDy = piece.centroid.y - neighborPiece.centroid.y;
        const cos = Math.cos(neighborState.rotation);
        const sin = Math.sin(neighborState.rotation);
        const rotatedDx = expectedDx * cos - expectedDy * sin;
        const rotatedDy = expectedDx * sin + expectedDy * cos;

        const expectedX = neighborState.x + rotatedDx;
        const expectedY = neighborState.y + rotatedDy;

        const dx = pos.x - expectedX;
        const dy = pos.y - expectedY;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const rotationDiff = angleDifference(rotation, neighborState.rotation);

        console.log(`[snap]   Piece ${pi} edge ${edge.edgeId}: dist=${distance.toFixed(1)}/${threshold.toFixed(1)} rotDiff=${rotationDiff.toFixed(3)}/${ROTATION_THRESHOLD.toFixed(3)}`);

        if (distance < threshold && rotationDiff < ROTATION_THRESHOLD) {
          console.log(`[snap]     ✓ SNAPPED!`);
          snappedEdges.push(edge.edgeId);
          if (!foundSnap) {
            // Compute correction offset: how much to shift the whole group
            snapDx = expectedX - pos.x;
            snapDy = expectedY - pos.y;
            snappedRotation = neighborState.rotation;
            foundSnap = true;
          }
        }
      }
    }
  }

  const newX = anchorX + snapDx;
  const newY = anchorY + snapDy;

  // Merge lock groups
  let newLockGroup: number[] = [...groupIndices];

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

    // Collect all lock group IDs to merge
    const groupIdsToMerge = new Set<number>();

    if (currentLockGroup !== null && currentLockGroup !== undefined) {
      groupIdsToMerge.add(currentLockGroup);
    }

    const snappedNeighborIndices = snappedEdges.map(edgeId => {
      const [a, b] = edgeId.split('-').map(Number);
      return groupIndices.has(a) ? b : a;
    });

    const neighborStates = await prisma.pieceState.findMany({
      where: {
        gameId,
        pieceIndex: { in: snappedNeighborIndices },
        lockGroup: { not: null },
      },
    });

    for (const ns of neighborStates) {
      groupIdsToMerge.add(ns.lockGroup!);
    }

    let lockGroupId: number;
    if (groupIdsToMerge.size > 0) {
      lockGroupId = Math.min(...groupIdsToMerge);
    } else {
      const maxGroup = await prisma.pieceState.aggregate({
        where: { gameId },
        _max: { lockGroup: true },
      });
      lockGroupId = (maxGroup._max.lockGroup || 0) + 1;
    }

    const allGroupIds = Array.from(groupIdsToMerge);
    if (allGroupIds.length > 0) {
      await prisma.pieceState.updateMany({
        where: {
          gameId,
          lockGroup: { in: allGroupIds },
        },
        data: { lockGroup: lockGroupId },
      });
    }

    // Also assign the lock group to all pieces that had no group
    for (const pi of groupIndices) {
      await prisma.pieceState.update({
        where: { gameId_pieceIndex: { gameId, pieceIndex: pi } },
        data: { lockGroup: lockGroupId },
      });
    }

    // Assign lock group to snapped neighbors that had no group
    for (const ni of snappedNeighborIndices) {
      await prisma.pieceState.update({
        where: { gameId_pieceIndex: { gameId, pieceIndex: ni } },
        data: { lockGroup: lockGroupId },
      });
    }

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
    newRotation: snappedRotation,
    newLockGroup,
  };
}

/** @deprecated Use checkSnapGroup instead */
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

  // Get the grabbed piece's current lock group (to exclude from snap checks)
  const currentPieceState = await prisma.pieceState.findFirst({
    where: { gameId, pieceIndex },
  });
  const currentLockGroup = currentPieceState?.lockGroup;

  console.log(`[snap] Checking snap for piece ${pieceIndex} at (${x.toFixed(1)}, ${y.toFixed(1)}) rotation ${rotation.toFixed(3)}`);

  const snappedEdges: string[] = [];
  let newX = x;
  let newY = y;
  let newRotation = rotation;
  let absoluteSnapped = false;

  // Check absolute position snap
  // Sprites use anchor(0.5) so their position is the centroid (center of bounds),
  // not correctPosition (top-left of grid cell).
  {
    const absDistance = Math.sqrt(
      (x - piece.centroid.x) ** 2 + (y - piece.centroid.y) ** 2
    );
    const absRotDiff = angleDifference(rotation, piece.correctRotation);

    console.log(`[snap]   Absolute: dist=${absDistance.toFixed(1)}/${threshold.toFixed(1)} rotDiff=${absRotDiff.toFixed(3)}/${ROTATION_THRESHOLD.toFixed(3)}`);

    if (absDistance < threshold && absRotDiff < ROTATION_THRESHOLD) {
      console.log(`[snap]     ✓ ABSOLUTE SNAP!`);
      newX = piece.centroid.x;
      newY = piece.centroid.y;
      newRotation = piece.correctRotation;
      absoluteSnapped = true;

      // Mark all edges to neighbors that are also at their correct absolute position as solved
      for (const edge of piece.edges) {
        const neighborState = await prisma.pieceState.findFirst({
          where: { gameId, pieceIndex: edge.neighborIndex },
        });
        if (!neighborState || neighborState.inPanel) continue;

        const neighborPiece = stencil.pieces[edge.neighborIndex];
        const nDist = Math.sqrt(
          (neighborState.x - neighborPiece.centroid.x) ** 2 +
          (neighborState.y - neighborPiece.centroid.y) ** 2
        );
        const nRotDiff = angleDifference(neighborState.rotation, neighborPiece.correctRotation);

        if (nDist < threshold && nRotDiff < ROTATION_THRESHOLD) {
          snappedEdges.push(edge.edgeId);
        }
      }
    }
  }

  // Check each edge (neighbor-relative snap) — skip if absolute snap already succeeded
  if (!absoluteSnapped)
  for (const edge of piece.edges) {
    const neighborState = await prisma.pieceState.findFirst({
      where: { gameId, pieceIndex: edge.neighborIndex },
    });

    if (!neighborState || neighborState.inPanel) {
      continue;
    }

    // Skip neighbors already in the same lock group
    if (currentLockGroup !== null && currentLockGroup !== undefined &&
        neighborState.lockGroup === currentLockGroup) {
      continue;
    }

    const neighborPiece = stencil.pieces[edge.neighborIndex];

    // Calculate expected position relative to neighbor (using centroid since sprites use anchor 0.5)
    const expectedDx = piece.centroid.x - neighborPiece.centroid.x;
    const expectedDy = piece.centroid.y - neighborPiece.centroid.y;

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

    // Check rotation difference — handle wraparound
    const rotationDiff = angleDifference(rotation, neighborState.rotation);

    console.log(`[snap]   Edge ${edge.edgeId}: dist=${distance.toFixed(1)}/${threshold.toFixed(1)} rotDiff=${rotationDiff.toFixed(3)}/${ROTATION_THRESHOLD.toFixed(3)}`);

    // Pieces snap if they're close in position AND have matching rotations
    if (distance < threshold && rotationDiff < ROTATION_THRESHOLD) {
      console.log(`[snap]     ✓ SNAPPED!`);
      snappedEdges.push(edge.edgeId);
      newX = expectedX;
      newY = expectedY;
      // Match the neighbor's rotation to ensure lock group has consistent rotation
      newRotation = neighborState.rotation;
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

    // Collect all lock group IDs that need to be merged:
    // 1. The grabbed piece's existing lock group
    // 2. All snapped neighbors' lock groups
    const groupIdsToMerge = new Set<number>();

    if (currentLockGroup !== null && currentLockGroup !== undefined) {
      groupIdsToMerge.add(currentLockGroup);
    }

    const snappedNeighborIndices = snappedEdges.map(edgeId => {
      const [a, b] = edgeId.split('-').map(Number);
      return a === pieceIndex ? b : a;
    });

    const neighborStates = await prisma.pieceState.findMany({
      where: {
        gameId,
        pieceIndex: { in: snappedNeighborIndices },
        lockGroup: { not: null },
      },
    });

    for (const ns of neighborStates) {
      groupIdsToMerge.add(ns.lockGroup!);
    }

    // Determine the target lock group ID
    let lockGroupId: number;
    if (groupIdsToMerge.size > 0) {
      lockGroupId = Math.min(...groupIdsToMerge);
    } else {
      // Create new lock group ID
      const maxGroup = await prisma.pieceState.aggregate({
        where: { gameId },
        _max: { lockGroup: true },
      });
      lockGroupId = (maxGroup._max.lockGroup || 0) + 1;
    }

    // Merge: update ALL pieces from all groups being merged + the grabbed piece
    const allGroupIds = Array.from(groupIdsToMerge);
    if (allGroupIds.length > 0) {
      await prisma.pieceState.updateMany({
        where: {
          gameId,
          lockGroup: { in: allGroupIds },
        },
        data: { lockGroup: lockGroupId },
      });
    }

    // Update the grabbed piece itself
    await prisma.pieceState.update({
      where: { gameId_pieceIndex: { gameId, pieceIndex } },
      data: { lockGroup: lockGroupId, x: newX, y: newY, rotation: newRotation },
    });

    // Get all pieces in the merged lock group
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

/**
 * Compute the smallest angle between two rotations, handling wraparound.
 * Returns a value in [0, π].
 */
function angleDifference(a: number, b: number): number {
  let diff = normalizeRotation(a - b);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return diff;
}
