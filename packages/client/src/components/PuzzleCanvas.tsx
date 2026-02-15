// packages/client/src/components/PuzzleCanvas.tsx
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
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
  const [deleted, setDeleted] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [trayVisible, setTrayVisible] = useState(true);
  const [progress, setProgress] = useState({ placed: 0, total: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const isMobile = 'ontouchstart' in window;
  const navigate = useNavigate();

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
        onPieceMove: (pieceIndex, x, y, groupPositions) => {
          socket.emit('piece:move', { pieceIndex, x, y, groupPositions });
        },
        onPieceDrop: (pieceIndex, x, y, rotation, inPanel) => {
          socket.emit('piece:drop', { pieceIndex, x, y, rotation, inPanel }, (response) => {
            if (response.error) {
              console.error('[drop] Error:', response.error);
              return;
            }

            // Apply group positions from server (authoritative)
            if (response.groupPositions) {
              game.applyGroupPositions(response.groupPositions);
            } else if (response.x !== undefined || response.y !== undefined || response.rotation !== undefined) {
              // Single piece correction
              game.updatePiecePosition(pieceIndex, response.x ?? x, response.y ?? y);
              game.updatePieceRotation(pieceIndex, response.rotation ?? rotation);
            }

            // Always sync lock group from server
            if (response.lockGroup) {
              game.updateLockGroupFromServer(response.lockGroup);
              game.playSnapShockwave(response.lockGroup);
            }

            game.updateSnapOverlay();
          });
        },
        onPieceRotate: (pieceIndex, rotation) => {
          socket.emit('piece:rotate', { pieceIndex, rotation });
        },
        onTrayShuffle: (order) => {
          socket.emit('tray:shuffle', { order });
        },
        onProgressUpdate: (placed, total) => {
          setProgress({ placed, total });
        },
        onTrayToggle: (visible) => {
          setTrayVisible(visible);
        },
      });

      // Handle socket events
      socket.on('piece:grabbed', ({ pieceIndex, lockGroup, byPlayer }) => {
        game.updateLockGroupFromServer(lockGroup);
        game.raisePieces(lockGroup);
      });

      socket.on('piece:moved', ({ pieceIndex, x, y, groupPositions }) => {
        if (groupPositions) {
          for (const pos of groupPositions) {
            game.updatePiecePosition(pos.pieceIndex, pos.x, pos.y);
          }
        } else {
          game.updatePiecePosition(pieceIndex, x, y);
        }
      });

      socket.on('piece:rotated', ({ pieceIndex, rotation }) => {
        game.updatePieceRotation(pieceIndex, rotation);
      });

      socket.on('piece:dropped', ({ pieceIndex, x, y, rotation, snapped, newLockGroup, inPanel, panelOrder, groupPositions }) => {
        // Lower all pieces involved (the dropped piece + its group)
        const droppedPieces = groupPositions
          ? groupPositions.map(p => p.pieceIndex)
          : [pieceIndex];
        game.lowerPieces(droppedPieces);

        if (groupPositions) {
          game.applyGroupPositions(groupPositions);
        } else {
          game.updatePiecePosition(pieceIndex, x, y);
          game.updatePieceRotation(pieceIndex, rotation);
        }
        game.updatePieceContainer(pieceIndex, inPanel, panelOrder);

        if (newLockGroup) {
          game.updateLockGroupFromServer(newLockGroup);
          game.lowerPieces(newLockGroup);
        }

        game.updateSnapOverlay();
      });

      socket.on('tray:shuffled', ({ order }) => {
        game.applyTrayOrder(order);
      });

      socket.on('piece:snapped', ({ edges, lockGroup }) => {
        game.updateLockGroupFromServer(lockGroup);
        game.playSnapShockwave(lockGroup);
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

      socket.on('game:deleted', () => {
        setDeleted(true);
      });

      socket.on('game:completed', () => {
        setCompleted(true);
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

  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      document.documentElement.requestFullscreen();
    }
  };

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: '100%', display: 'block' }}
      />
      {progress.total > 0 && (
        <div
          style={{
            position: 'absolute',
            top: 8,
            right: 8,
            background: 'rgba(0, 0, 0, 0.55)',
            borderRadius: '6px',
            padding: '6px 10px',
            zIndex: 10,
            minWidth: '90px',
            pointerEvents: 'none',
          }}
        >
          <div style={{ color: '#fff', fontSize: '12px', textAlign: 'center', marginBottom: '4px' }}>
            {progress.placed} / {progress.total} pieces
          </div>
          <div style={{ background: 'rgba(255, 255, 255, 0.15)', borderRadius: '2px', height: '4px', overflow: 'hidden' }}>
            <div
              style={{
                background: '#4fc3f7',
                height: '100%',
                width: `${(progress.placed / progress.total) * 100}%`,
                borderRadius: '2px',
                transition: 'width 0.3s ease',
              }}
            />
          </div>
        </div>
      )}
      {isMobile && (
        <button
          onClick={toggleFullscreen}
          style={{
            position: 'absolute',
            top: 8,
            left: 8,
            padding: '4px 8px',
            fontSize: '16px',
            background: 'rgba(0,0,0,0.55)',
            color: '#ccc',
            border: 'none',
            borderRadius: '6px',
            cursor: 'pointer',
            zIndex: 10,
            lineHeight: 1,
          }}
          title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        >
          {isFullscreen ? '\u2716' : '\u26F6'}
        </button>
      )}
      {trayVisible && (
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
          &#x27F3; Shuffle
        </button>
      )}
      {completed && (
        <div style={{
          position: 'absolute',
          inset: 0,
          background: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 100,
        }}>
          <div style={{
            background: '#1a1a2e',
            border: '1px solid rgba(255, 255, 255, 0.15)',
            borderRadius: '12px',
            padding: '32px 40px',
            textAlign: 'center',
            maxWidth: '400px',
          }}>
            <h2 style={{ margin: '0 0 12px', color: '#fff' }}>Puzzle Complete!</h2>
            <p style={{ color: '#999', margin: '0 0 24px' }}>
              Congratulations! You solved the puzzle together.
            </p>
            <button
              className="btn-primary"
              onClick={() => navigate('/')}
              style={{ padding: '10px 24px' }}
            >
              Back to Lobby
            </button>
          </div>
        </div>
      )}
      {deleted && (
        <div style={{
          position: 'absolute',
          inset: 0,
          background: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 100,
        }}>
          <div style={{
            background: '#1a1a2e',
            border: '1px solid rgba(255, 255, 255, 0.15)',
            borderRadius: '12px',
            padding: '32px 40px',
            textAlign: 'center',
            maxWidth: '400px',
          }}>
            <h2 style={{ margin: '0 0 12px', color: '#fff' }}>Game Deleted</h2>
            <p style={{ color: '#999', margin: '0 0 24px' }}>
              This game has been deleted by another player.
            </p>
            <button
              className="btn-primary"
              onClick={() => navigate('/')}
              style={{ padding: '10px 24px' }}
            >
              Return to Lobby
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
