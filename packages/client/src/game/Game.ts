// packages/client/src/game/Game.ts
import { Application, Container, Sprite, Texture, Rectangle, Graphics, Text, TextStyle, ColorMatrixFilter, Point, Polygon } from 'pixi.js';
import type { Stencil, GameState } from '@mp-puzzler/shared';
import { generateSpriteSheet, GeneratedSpriteSheet } from './SpriteSheetGenerator';
import { InputManager } from './InputManager';

interface BoardTransform {
  x: number;
  y: number;
  rotation: number;
  scale: number;
}

export class Game {
  private app!: Application;

  // Container hierarchy
  private boardContainer!: Container;
  private trayContainer!: Container;
  private trayBackground!: Graphics;
  private trayPiecesContainer!: Container;
  private puzzleOutline!: Graphics;

  // State
  private pieces: Map<number, Sprite> = new Map();
  private pieceInTray: Map<number, boolean> = new Map();
  private pieceLockGroups: Map<number, number | null> = new Map();
  private spriteSheet: GeneratedSpriteSheet | null = null;
  private stencil: Stencil | null = null;
  public cursors: Map<string, { sprite: Container; label: Text }> = new Map();

  // Board transform state
  private boardTransform: BoardTransform = { x: 0, y: 0, rotation: 0, scale: 1 };

  // Tray state
  private trayHeight = 120;
  private trayScrollX = 0;
  private trayPieceSpacing = 100;
  private trayPiecePadding = 60;

  // Drag state
  private isDragging = false;
  private draggedPiece: Sprite | null = null;
  private dragOffset = { x: 0, y: 0 };
  private dragStartedInTray = false;
  private draggedLockGroup: number[] = [];
  private lockGroupOffsets: Map<number, { x: number; y: number }> = new Map();

  // Debug state
  private debugMode = false;

  // Rotation state
  private isRotatingPiece = false;
  private rotatingPiece: Sprite | null = null;
  private rotationStartX = 0;
  private rotationStartAngle = 0;
  private rotatingLockGroup: number[] = [];
  private rotationGroupOffsets: Map<number, { x: number; y: number; angle: number }> = new Map();

  // Board interaction state
  private isPanning = false;
  private isRotatingBoard = false;
  private panStart = { x: 0, y: 0 };
  private boardTransformStart: BoardTransform = { x: 0, y: 0, rotation: 0, scale: 1 };

  // Smooth animation state
  private targetScale = 1;
  private targetBoardX = 0;
  private targetBoardY = 0;
  private targetTrayScrollX = 0;
  private animationLerpSpeed = 0.15;

  // Piece scale animation state
  private pieceScaleAnimations: Map<number, { current: number; target: number; speed: number }> = new Map();

  // Input manager
  private inputManager!: InputManager;
  private handleWindowMouseUp?: () => void;

  // Event handlers
  private onPieceGrab?: (pieceIndex: number) => void;
  private onPieceMove?: (pieceIndex: number, x: number, y: number) => void;
  private onPieceDrop?: (pieceIndex: number, x: number, y: number, rotation: number, inPanel: boolean) => void;
  private onPieceRotate?: (pieceIndex: number, rotation: number) => void;

  // Lifecycle
  private initialized = false;
  private destroyed = false;

  constructor() {
    this.app = new Application();
  }

  async init(canvas: HTMLCanvasElement) {
    if (this.destroyed) return;

    await this.app.init({
      canvas,
      resizeTo: canvas.parentElement!,
      backgroundColor: 0x0e0e1a,
      antialias: true,
    });

    if (this.destroyed) return;

    // Handle WebGL context loss - stop rendering to prevent browser lockup
    this.app.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      console.warn('[game] WebGL context lost, stopping renderer');
      try {
        this.app.ticker.stop();
      } catch (err) {
        console.warn('[game] Failed to stop ticker:', err);
      }
    });

    this.app.canvas.addEventListener('webglcontextrestored', () => {
      console.log('[game] WebGL context restored, restarting renderer');
      this.app.ticker.start();
    });

    // Smooth animation loop - only animates scroll wheel zoom/tray scroll
    this.app.ticker.add(() => {
      // Skip animation when user is actively panning/rotating
      if (this.isPanning || this.isRotatingBoard) {
        this.targetScale = this.boardTransform.scale;
        this.targetBoardX = this.boardTransform.x;
        this.targetBoardY = this.boardTransform.y;
        return;
      }

      const lerp = this.animationLerpSpeed;

      // Smooth zoom + pan
      const ds = this.targetScale - this.boardTransform.scale;
      const dx = this.targetBoardX - this.boardTransform.x;
      const dy = this.targetBoardY - this.boardTransform.y;
      if (Math.abs(ds) > 0.0001 || Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        this.boardTransform.scale += ds * lerp;
        this.boardTransform.x += dx * lerp;
        this.boardTransform.y += dy * lerp;
        this.applyBoardTransform();
      }

      // Smooth tray scroll
      const dt = this.targetTrayScrollX - this.trayScrollX;
      if (Math.abs(dt) > 0.5) {
        this.trayScrollX += dt * lerp;
        this.updateTrayPiecePositions();
      }

      // Smooth piece scale animations
      for (const [pieceIndex, anim] of this.pieceScaleAnimations) {
        const sprite = this.pieces.get(pieceIndex);
        if (!sprite) {
          this.pieceScaleAnimations.delete(pieceIndex);
          continue;
        }

        const delta = anim.target - anim.current;
        if (Math.abs(delta) > 0.001) {
          anim.current += delta * anim.speed;
          sprite.scale.set(anim.current);
        } else {
          // Animation complete
          sprite.scale.set(anim.target);
          this.pieceScaleAnimations.delete(pieceIndex);
        }
      }
    });

    // Create container hierarchy
    this.setupContainers();

    // Setup input manager
    this.inputManager = new InputManager(canvas, this);

    // Setup viewport controls
    this.setupViewportControls();

    // Handle window resize
    window.addEventListener('resize', this.handleResize);

    this.initialized = true;
  }

  private setupContainers() {
    this.app.stage.sortableChildren = true;

    // Board container - transforms applied here
    this.boardContainer = new Container();
    this.boardContainer.sortableChildren = true;
    this.boardContainer.zIndex = 0;
    this.app.stage.addChild(this.boardContainer);

    // Puzzle outline
    this.puzzleOutline = new Graphics();
    this.boardContainer.addChild(this.puzzleOutline);

    // Tray container - fixed to bottom
    this.trayContainer = new Container();
    this.app.stage.addChild(this.trayContainer);

    // Tray background
    this.trayBackground = new Graphics();
    this.trayContainer.addChild(this.trayBackground);

    // Tray pieces container (for scrolling)
    this.trayPiecesContainer = new Container();
    this.trayContainer.addChild(this.trayPiecesContainer);

    // Initial tray render
    this.renderTrayBackground();
  }

  private renderTrayBackground() {
    const width = this.app.screen.width;
    const height = this.app.screen.height;

    this.trayBackground.clear();

    // Semi-transparent dark background
    this.trayBackground.rect(0, height - this.trayHeight, width, this.trayHeight);
    this.trayBackground.fill({ color: 0x0d0d1a, alpha: 0.9 });

    // Top border
    this.trayBackground.rect(0, height - this.trayHeight, width, 2);
    this.trayBackground.fill({ color: 0x4fc3f7, alpha: 0.5 });

    // Position tray pieces container
    this.trayPiecesContainer.y = height - this.trayHeight / 2;
  }

  private handleResize = () => {
    this.renderTrayBackground();
    this.updateTrayPiecePositions();
  };

  // Coordinate conversion: screen/global space -> board container local space
  screenToBoard(point: { x: number; y: number }): Point {
    return this.boardContainer.toLocal(new Point(point.x, point.y));
  }

  // Coordinate conversion: board container local space -> screen/global space
  boardToScreen(point: { x: number; y: number }): Point {
    return this.boardContainer.toGlobal(new Point(point.x, point.y));
  }

  // Apply board transform to container
  private applyBoardTransform() {
    this.boardContainer.x = this.boardTransform.x;
    this.boardContainer.y = this.boardTransform.y;
    this.boardContainer.rotation = this.boardTransform.rotation;
    this.boardContainer.scale.set(this.boardTransform.scale);
  }

  // Check if point is in tray area
  isInTray(screenY: number): boolean {
    return screenY > this.app.screen.height - this.trayHeight;
  }

  // Get tray bounds
  getTrayBounds() {
    return {
      y: this.app.screen.height - this.trayHeight,
      height: this.trayHeight,
    };
  }

  async loadPuzzle(imageUrl: string, stencil: Stencil, state: GameState) {
    this.stencil = stencil;

    // Generate sprite sheet
    this.spriteSheet = await generateSpriteSheet(imageUrl, stencil);
    const baseTexture = Texture.from(this.spriteSheet.canvas);

    // Create sprites for each piece
    for (const frame of this.spriteSheet.frames) {
      const piece = stencil.pieces[frame.pieceIndex];
      const pieceState = state.pieces.find((p) => p.index === frame.pieceIndex)!;

      const texture = new Texture({
        source: baseTexture.source,
        frame: new Rectangle(frame.x, frame.y, frame.width, frame.height),
      });

      const sprite = new Sprite(texture);
      sprite.anchor.set(0.5);
      sprite.eventMode = 'static';
      sprite.cursor = 'grab';

      // Set pixel-perfect hit area from piece path
      const hitPoints = this.svgPathToPolygonPoints(
        piece.path,
        piece.bounds.x + piece.bounds.w / 2,
        piece.bounds.y + piece.bounds.h / 2
      );
      sprite.hitArea = new Polygon(hitPoints);

      // Store piece index
      (sprite as any).pieceIndex = frame.pieceIndex;

      // Setup drag handlers
      this.setupPieceDrag(sprite);

      this.pieces.set(frame.pieceIndex, sprite);
      this.pieceLockGroups.set(frame.pieceIndex, pieceState.lockGroup);

      // Position and add to correct container
      if (pieceState.inPanel) {
        this.pieceInTray.set(frame.pieceIndex, true);
        sprite.x = this.trayPiecePadding + (pieceState.panelOrder || 0) * this.trayPieceSpacing;
        sprite.y = 0; // Relative to trayPiecesContainer
        sprite.rotation = pieceState.rotation;
        this.trayPiecesContainer.addChild(sprite);
      } else {
        this.pieceInTray.set(frame.pieceIndex, false);
        sprite.x = pieceState.x + piece.bounds.w / 2;
        sprite.y = pieceState.y + piece.bounds.h / 2;
        sprite.rotation = pieceState.rotation;
        this.boardContainer.addChild(sprite);
      }
    }

    // Set tray scale and spacing BEFORE centering so pieces are positioned correctly
    const trayScale = this.calculateTrayScale();
    this.trayPiecesContainer.scale.set(trayScale);
    this.trayPieceSpacing = this.calculateTraySpacing(trayScale);

    // Reposition tray pieces with correct spacing
    this.redistributeTrayPieces();

    // Center board initially
    this.centerBoard();

    // Draw puzzle outline
    this.drawPuzzleOutline();
  }

  private centerBoard() {
    if (!this.stencil) return;

    const boardWidth = this.stencil.imageWidth;
    const boardHeight = this.stencil.imageHeight;
    const screenWidth = this.app.screen.width;
    const screenHeight = this.app.screen.height - this.trayHeight;

    // Calculate scale to fit
    const scaleX = screenWidth / boardWidth;
    const scaleY = screenHeight / boardHeight;
    const scale = Math.min(scaleX, scaleY) * 0.8;

    this.boardTransform.scale = scale;
    this.boardTransform.x = screenWidth / 2;
    this.boardTransform.y = screenHeight / 2;
    this.boardTransform.rotation = 0;

    // Offset to center the puzzle (pieces are positioned from top-left)
    this.boardTransform.x -= (boardWidth * scale) / 2;
    this.boardTransform.y -= (boardHeight * scale) / 2;

    this.applyBoardTransform();

    // Sync animation targets
    this.targetScale = this.boardTransform.scale;
    this.targetBoardX = this.boardTransform.x;
    this.targetBoardY = this.boardTransform.y;
    this.targetTrayScrollX = this.trayScrollX;
  }

  private updateTrayPiecePositions() {
    // Apply scroll offset
    this.trayPiecesContainer.x = -this.trayScrollX;
  }

  /**
   * Redistribute tray pieces evenly with current spacing (preserves order)
   */
  private redistributeTrayPieces() {
    const trayPieces: { pieceIndex: number; sprite: Sprite }[] = [];
    for (const [pieceIndex, inTray] of this.pieceInTray) {
      if (!inTray) continue;
      const sprite = this.pieces.get(pieceIndex);
      if (sprite) trayPieces.push({ pieceIndex, sprite });
    }
    // Sort by current x position to preserve order
    trayPieces.sort((a, b) => a.sprite.x - b.sprite.x);
    for (let i = 0; i < trayPieces.length; i++) {
      trayPieces[i].sprite.x = this.trayPiecePadding + i * this.trayPieceSpacing;
      trayPieces[i].sprite.y = 0;
    }
  }

  /**
   * Shuffle tray pieces randomly and redistribute with even spacing
   */
  shuffleTray() {
    const trayPieces: { pieceIndex: number; sprite: Sprite }[] = [];
    for (const [pieceIndex, inTray] of this.pieceInTray) {
      if (!inTray) continue;
      const sprite = this.pieces.get(pieceIndex);
      if (sprite) trayPieces.push({ pieceIndex, sprite });
    }
    // Fisher-Yates shuffle
    for (let i = trayPieces.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [trayPieces[i], trayPieces[j]] = [trayPieces[j], trayPieces[i]];
    }
    for (let i = 0; i < trayPieces.length; i++) {
      trayPieces[i].sprite.x = this.trayPiecePadding + i * this.trayPieceSpacing;
      trayPieces[i].sprite.y = 0;
    }
    // Reset scroll
    this.trayScrollX = 0;
    this.targetTrayScrollX = 0;
    this.updateTrayPiecePositions();
  }

  private getPiecesWithMatchingEdges(pieceIndex: number): number[] {
    if (!this.stencil) return [];

    const piece = this.stencil.pieces[pieceIndex];
    if (!piece) return [];

    // Get all neighbor indices from this piece's edges
    return piece.edges.map(e => e.neighborIndex).filter(idx => idx !== -1);
  }

  /**
   * Get all pieces in the same lock group as the given piece
   */
  private getPiecesInLockGroup(pieceIndex: number): number[] {
    const lockGroupId = this.pieceLockGroups.get(pieceIndex);

    // If no lock group, piece is alone
    if (lockGroupId === null || lockGroupId === undefined) {
      return [pieceIndex];
    }

    // Find all pieces with same lock group ID
    const groupPieces: number[] = [];
    for (const [idx, groupId] of this.pieceLockGroups) {
      if (groupId === lockGroupId) {
        groupPieces.push(idx);
      }
    }

    return groupPieces;
  }

  /**
   * Update lock group membership for pieces
   */
  private updateLockGroup(pieceIndices: number[], lockGroupId: number | null) {
    for (const idx of pieceIndices) {
      this.pieceLockGroups.set(idx, lockGroupId);
    }
  }

  /**
   * Parse an SVG path string into polygon points for hit testing.
   * Converts M, L, C, and Z commands into a flat array of [x, y, x, y, ...].
   * Cubic beziers are flattened by sampling points along the curve.
   */
  private svgPathToPolygonPoints(svgPath: string, offsetX: number, offsetY: number): number[] {
    const points: number[] = [];
    // Tokenize: split on command letters, keeping the letter
    const commands = svgPath.match(/[MLCZ][^MLCZ]*/gi) || [];
    let cx = 0, cy = 0;

    for (const cmd of commands) {
      const type = cmd[0].toUpperCase();
      const nums = cmd.slice(1).trim().split(/[\s,]+/).filter(s => s.length > 0).map(Number);

      if (type === 'M') {
        cx = nums[0]; cy = nums[1];
        points.push(cx - offsetX, cy - offsetY);
      } else if (type === 'L') {
        cx = nums[0]; cy = nums[1];
        points.push(cx - offsetX, cy - offsetY);
      } else if (type === 'C') {
        // Cubic bezier: C x1 y1 x2 y2 x y (may have multiple sets)
        for (let i = 0; i < nums.length; i += 6) {
          const x1 = nums[i], y1 = nums[i + 1];
          const x2 = nums[i + 2], y2 = nums[i + 3];
          const x3 = nums[i + 4], y3 = nums[i + 5];
          // Sample the bezier curve
          const steps = 8;
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const mt = 1 - t;
            const px = mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
            const py = mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
            points.push(px - offsetX, py - offsetY);
          }
          cx = x3; cy = y3;
        }
      }
      // Z closes the path, no points needed
    }
    return points;
  }

  private drawPuzzleOutline() {
    if (!this.stencil) return;

    this.puzzleOutline.clear();
    this.puzzleOutline.rect(0, 0, this.stencil.imageWidth, this.stencil.imageHeight);
    this.puzzleOutline.fill({ color: 0x1a1a2e, alpha: 0.5 });
    this.puzzleOutline.stroke({ color: 0x4fc3f7, alpha: 0.3, width: 2 });
  }

  private calculateTrayScale(): number {
    if (!this.stencil || this.stencil.pieces.length === 0) return 1;

    // Find the maximum piece dimensions
    let maxHeight = 0;
    for (const piece of this.stencil.pieces) {
      maxHeight = Math.max(maxHeight, piece.bounds.h);
    }

    // Scale so pieces fit in tray with some padding
    const targetHeight = this.trayHeight - 20; // 10px padding top and bottom
    const scale = Math.min(1, targetHeight / maxHeight);

    return scale;
  }

  private calculateTraySpacing(_trayScale: number): number {
    if (!this.stencil || this.stencil.pieces.length === 0) return 100;

    // Calculate average piece width in local (unscaled) coordinates
    // Positions are in the tray container's local space, which is then scaled by trayScale
    let totalWidth = 0;
    for (const piece of this.stencil.pieces) {
      totalWidth += piece.bounds.w;
    }
    const avgPieceWidth = totalWidth / this.stencil.pieces.length;

    // Set padding to half a piece width so first piece doesn't clip the edge
    this.trayPiecePadding = avgPieceWidth / 2;

    // Fixed relative gap: ~0.14 * piece diameter between each piece
    return avgPieceWidth * 1.14;
  }

  /**
   * Animate a piece's scale smoothly from current to target
   */
  private animatePieceScale(pieceIndex: number, targetScale: number, duration: number = 250) {
    const sprite = this.pieces.get(pieceIndex);
    if (!sprite) return;

    const currentScale = sprite.scale.x;

    // Calculate lerp speed based on duration
    // At 60fps, we want to reach target in 'duration' ms
    // Using lerp formula: remaining = initial * (1 - speed)^frames
    // To reach near-target in N frames: speed ≈ 3 / N (rule of thumb for smooth animation)
    const framesFor95Percent = (duration / 1000) * 60; // Convert ms to frames at 60fps
    const speed = Math.min(0.3, 3 / framesFor95Percent); // Cap at 0.3 for stability

    this.pieceScaleAnimations.set(pieceIndex, {
      current: currentScale,
      target: targetScale,
      speed: speed,
    });

    console.log('[scale-anim] Started animation for piece', pieceIndex, {
      from: currentScale,
      to: targetScale,
      duration: `${duration}ms`,
      speed: speed,
    });
  }

  private setupPieceDrag(sprite: Sprite) {
    // Hover highlight
    const hoverFilter = new ColorMatrixFilter();
    hoverFilter.brightness(1.2, false);

    sprite.on('pointerover', () => {
      if (!this.isDragging) {
        sprite.filters = [hoverFilter];

        // Debug mode: highlight pieces with matching edges
        if (this.debugMode) {
          const pieceIndex = (sprite as any).pieceIndex;
          const matchingPieces = this.getPiecesWithMatchingEdges(pieceIndex);
          for (const matchIdx of matchingPieces) {
            const matchSprite = this.pieces.get(matchIdx);
            if (matchSprite && matchSprite !== sprite) {
              matchSprite.filters = [hoverFilter];
            }
          }
        }
      }
    });

    sprite.on('pointerout', () => {
      if (!this.isDragging) {
        sprite.filters = [];

        // Debug mode: clear matching piece highlights
        if (this.debugMode) {
          const pieceIndex = (sprite as any).pieceIndex;
          const matchingPieces = this.getPiecesWithMatchingEdges(pieceIndex);
          for (const matchIdx of matchingPieces) {
            const matchSprite = this.pieces.get(matchIdx);
            if (matchSprite) {
              matchSprite.filters = [];
            }
          }
        }
      }
    });

    sprite.on('pointerdown', (e) => {
      // Only handle left click for drag
      if (e.button !== 0) return;
      if (this.isDragging) return;

      const pieceIndex = (sprite as any).pieceIndex;
      const inTray = this.pieceInTray.get(pieceIndex);

      this.isDragging = true;
      this.draggedPiece = sprite;
      this.dragStartedInTray = inTray || false;
      sprite.cursor = 'grabbing';
      sprite.zIndex = 1000;

      // Raise board container above tray while dragging
      this.boardContainer.zIndex = 10;

      // Calculate drag offset in the piece's current container space
      const container = inTray ? this.trayPiecesContainer : this.boardContainer;
      const localPos = e.getLocalPosition(container);
      this.dragOffset.x = localPos.x - sprite.x;
      this.dragOffset.y = localPos.y - sprite.y;

      // Get lock group and calculate offsets for all pieces
      this.draggedLockGroup = this.getPiecesInLockGroup(pieceIndex);
      this.lockGroupOffsets.clear();

      for (const groupPieceIndex of this.draggedLockGroup) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite && groupPieceIndex !== pieceIndex) {
          // Calculate offset relative to the grabbed piece
          this.lockGroupOffsets.set(groupPieceIndex, {
            x: groupSprite.x - sprite.x,
            y: groupSprite.y - sprite.y,
          });
          // Raise z-index for all pieces in group
          groupSprite.zIndex = 1000;
        }
      }

      console.log('[drag] GRAB piece', pieceIndex, {
        container: inTray ? 'tray' : 'board',
        lockGroup: this.draggedLockGroup,
        spritePos: { x: sprite.x, y: sprite.y },
        cursorLocal: { x: localPos.x, y: localPos.y },
        dragOffset: { ...this.dragOffset },
      });

      this.onPieceGrab?.(pieceIndex);
    });

    sprite.on('globalpointermove', (e) => {
      if (!this.isDragging || this.draggedPiece !== sprite) return;

      const pieceIndex = (sprite as any).pieceIndex;
      const inTray = this.pieceInTray.get(pieceIndex);
      const cursorInTray = this.isInTray(e.global.y);

      // If piece is in tray and cursor moves out, transfer entire lock group to board
      if (inTray && !cursorInTray) {
        const trayScale = this.calculateTrayScale();

        // Transfer ALL pieces in lock group to board
        for (const groupPieceIndex of this.draggedLockGroup) {
          const groupSprite = this.pieces.get(groupPieceIndex);
          if (groupSprite && this.pieceInTray.get(groupPieceIndex)) {
            this.trayPiecesContainer.removeChild(groupSprite);
            this.boardContainer.addChild(groupSprite);
            this.pieceInTray.set(groupPieceIndex, false);

            // Animate scale from tray scale to 1.0 (board scale)
            groupSprite.scale.set(trayScale);
            this.animatePieceScale(groupPieceIndex, 1.0, 250);
          }
        }

        // Place grabbed piece at cursor position in board space
        const boardPos = e.getLocalPosition(this.boardContainer);
        sprite.x = boardPos.x;
        sprite.y = boardPos.y;

        // Update lock group pieces with their offsets
        for (const groupPieceIndex of this.draggedLockGroup) {
          if (groupPieceIndex !== pieceIndex) {
            const groupSprite = this.pieces.get(groupPieceIndex);
            const offset = this.lockGroupOffsets.get(groupPieceIndex);
            if (groupSprite && offset) {
              groupSprite.x = sprite.x + offset.x;
              groupSprite.y = sprite.y + offset.y;
            }
          }
        }

        // Reset drag offset since piece is now at cursor
        this.dragOffset.x = 0;
        this.dragOffset.y = 0;

        console.log('[drag] TRANSFER tray->board lock group', this.draggedLockGroup);
      }

      // Update position in the appropriate container space
      const currentInTray = this.pieceInTray.get(pieceIndex);
      const container = currentInTray ? this.trayPiecesContainer : this.boardContainer;
      const localPos = e.getLocalPosition(container);
      sprite.x = localPos.x - this.dragOffset.x;
      sprite.y = localPos.y - this.dragOffset.y;

      // Constrain Y to stay within tray (centered vertically)
      if (currentInTray) {
        sprite.y = 0;
      }

      // Update all pieces in lock group maintaining offsets
      for (const groupPieceIndex of this.draggedLockGroup) {
        if (groupPieceIndex !== pieceIndex) {
          const groupSprite = this.pieces.get(groupPieceIndex);
          const offset = this.lockGroupOffsets.get(groupPieceIndex);
          if (groupSprite && offset) {
            groupSprite.x = sprite.x + offset.x;
            groupSprite.y = sprite.y + offset.y;

            // Constrain in tray
            if (currentInTray) {
              groupSprite.y = 0;
            }
          }
        }
      }

      this.onPieceMove?.(pieceIndex, sprite.x, sprite.y);
    });

    const handleDrop = () => {
      if (this.draggedPiece !== sprite) return;

      const pieceIndex = (sprite as any).pieceIndex;
      const inTray = this.pieceInTray.get(pieceIndex);

      this.isDragging = false;
      sprite.cursor = 'grab';
      sprite.zIndex = 0;
      sprite.filters = [];
      this.boardContainer.zIndex = 0;

      // Reset z-index for all pieces in lock group
      for (const groupPieceIndex of this.draggedLockGroup) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite && groupPieceIndex !== pieceIndex) {
          groupSprite.zIndex = 0;
        }
      }

      // Check if dropped in tray zone
      const globalPos = sprite.getGlobalPosition();
      const droppedInTrayZone = this.isInTray(globalPos.y);

      if (droppedInTrayZone) {
        // Move entire lock group to tray
        if (!inTray) {
          const trayScale = this.calculateTrayScale();

          for (const groupPieceIndex of this.draggedLockGroup) {
            const groupSprite = this.pieces.get(groupPieceIndex);
            if (groupSprite && !this.pieceInTray.get(groupPieceIndex)) {
              this.boardContainer.removeChild(groupSprite);
              this.trayPiecesContainer.addChild(groupSprite);
              this.pieceInTray.set(groupPieceIndex, true);

              // Position in tray
              const offset = this.lockGroupOffsets.get(groupPieceIndex);
              if (groupPieceIndex === pieceIndex) {
                const trayLocalPos = this.trayPiecesContainer.toLocal(globalPos);
                groupSprite.x = trayLocalPos.x;
              } else if (offset) {
                groupSprite.x = sprite.x + offset.x;
              }
              groupSprite.y = 0;

              // Animate scale: start at 1/trayScale (preserves visual size from board) → 1.0 (tray local)
              groupSprite.scale.set(1.0 / trayScale);
              this.animatePieceScale(groupPieceIndex, 1.0, 250);
            }
          }

          console.log('[drag] DROP board->tray lock group', this.draggedLockGroup);
        } else {
          console.log('[drag] DROP in tray (stayed) lock group', this.draggedLockGroup);
        }
      } else {
        console.log('[drag] DROP on board lock group', this.draggedLockGroup);
      }

      const inPanel = this.pieceInTray.get(pieceIndex) || false;
      this.onPieceDrop?.(pieceIndex, sprite.x, sprite.y, sprite.rotation, inPanel);

      // Clear lock group drag state
      this.draggedPiece = null;
      this.dragStartedInTray = false;
      this.draggedLockGroup = [];
      this.lockGroupOffsets.clear();
    };

    sprite.on('pointerup', handleDrop);
    sprite.on('pointerupoutside', handleDrop);
  }

  private setupViewportControls() {
    const canvas = this.app.canvas;

    // Prevent context menu on right click
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Prevent middle-click auto-scroll
    canvas.addEventListener('auxclick', (e) => e.preventDefault());
    canvas.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });

    // Keyboard listener for debug mode toggle
    window.addEventListener('keydown', (e) => {
      if (e.key === '`' || e.key === '~') {
        this.debugMode = !this.debugMode;
        (window as any).DEBUG = this.debugMode;
        console.log('[debug] Debug mode:', this.debugMode ? 'ON' : 'OFF');
      }
    });

    // Mouse wheel for zoom (board) or scroll (tray)
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();

      const rect = canvas.getBoundingClientRect();
      const screenX = e.clientX - rect.left;
      const screenY = e.clientY - rect.top;

      if (this.isInTray(screenY)) {
        // Smooth tray scroll
        this.targetTrayScrollX += e.deltaY;
        // Clamp target
        const trayPieceCount = Array.from(this.pieceInTray.values()).filter((v) => v).length;
        const maxScroll = Math.max(0, trayPieceCount * this.trayPieceSpacing - this.app.screen.width + this.trayPiecePadding * 2);
        this.targetTrayScrollX = Math.max(0, Math.min(maxScroll, this.targetTrayScrollX));
      } else {
        // Smooth zoom toward cursor
        const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1;
        this.smoothZoomAtPoint(screenX, screenY, zoomFactor);
      }
    });

    // Mouse down for pan/rotate
    canvas.addEventListener('mousedown', (e) => {
      if (this.isDragging) return;

      const rect = canvas.getBoundingClientRect();
      const screenX = e.clientX - rect.left;
      const screenY = e.clientY - rect.top;

      // Check if clicking on a piece
      const hitPiece = this.getPieceAtScreen(screenX, screenY);

      if (e.button === 1) {
        // Middle click - pan tray regardless of piece hover
        if (this.isInTray(screenY)) {
          this.inputManager.startTrayDrag(screenX);
          e.preventDefault();
          return;
        }
      }

      if (e.button === 0) {
        // Left click
        if (!hitPiece && !this.isInTray(screenY)) {
          // Pan board
          this.isPanning = true;
          this.panStart = { x: screenX, y: screenY };
          this.boardTransformStart = { ...this.boardTransform };
          canvas.requestPointerLock();
        } else if (this.isInTray(screenY) && !hitPiece) {
          // Tray drag scroll
          this.inputManager.startTrayDrag(screenX);
        }
      } else if (e.button === 2) {
        // Right click
        if (hitPiece) {
          // Rotate piece - grab it first if not already grabbed
          const pieceIndex = (hitPiece as any).pieceIndex;
          if (!this.isDragging) {
            this.onPieceGrab?.(pieceIndex);
          }
          this.isRotatingPiece = true;
          this.rotatingPiece = hitPiece;
          this.rotationStartAngle = hitPiece.rotation;
          hitPiece.zIndex = 1000;

          // Get lock group and calculate offsets for rotation
          this.rotatingLockGroup = this.getPiecesInLockGroup(pieceIndex);
          this.rotationGroupOffsets.clear();

          for (const groupPieceIndex of this.rotatingLockGroup) {
            const groupSprite = this.pieces.get(groupPieceIndex);
            if (groupSprite && groupPieceIndex !== pieceIndex) {
              // Calculate offset from rotating piece
              const dx = groupSprite.x - hitPiece.x;
              const dy = groupSprite.y - hitPiece.y;
              // Store distance and angle relative to rotating piece
              const distance = Math.sqrt(dx * dx + dy * dy);
              const angle = Math.atan2(dy, dx);
              this.rotationGroupOffsets.set(groupPieceIndex, {
                x: dx,
                y: dy,
                angle: angle,
              });
              // Raise z-index for all pieces in group
              groupSprite.zIndex = 1000;
            }
          }

          canvas.requestPointerLock();
        } else if (!this.isInTray(screenY)) {
          // Rotate board
          this.isRotatingBoard = true;
          this.panStart = { x: screenX, y: screenY };
          this.boardTransformStart = { ...this.boardTransform };
          canvas.requestPointerLock();
        }
      }
    });

    // Mouse move for pan/rotate
    canvas.addEventListener('mousemove', (e) => {
      if (this.isPanning) {
        const dx = e.movementX;
        const dy = e.movementY;
        this.boardTransform.x += dx;
        this.boardTransform.y += dy;
        this.applyBoardTransform();
      } else if (this.isRotatingBoard) {
        const dx = e.movementX;
        this.boardTransform.rotation += dx * 0.005;
        this.applyBoardTransform();
      } else if (this.isRotatingPiece && this.rotatingPiece) {
        const dx = e.movementX;
        const dy = e.movementY;
        const rotationDelta = (dx - dy) * 0.01;
        this.rotatingPiece.rotation += rotationDelta;
        const pieceIndex = (this.rotatingPiece as any).pieceIndex;

        // Rotate all pieces in lock group around the rotating piece
        for (const groupPieceIndex of this.rotatingLockGroup) {
          if (groupPieceIndex !== pieceIndex) {
            const groupSprite = this.pieces.get(groupPieceIndex);
            const offset = this.rotationGroupOffsets.get(groupPieceIndex);
            if (groupSprite && offset) {
              // Rotate the offset vector by the rotation delta
              const cos = Math.cos(rotationDelta);
              const sin = Math.sin(rotationDelta);
              const newDx = offset.x * cos - offset.y * sin;
              const newDy = offset.x * sin + offset.y * cos;

              // Update position relative to rotating piece
              groupSprite.x = this.rotatingPiece.x + newDx;
              groupSprite.y = this.rotatingPiece.y + newDy;

              // Update rotation
              groupSprite.rotation += rotationDelta;

              // Update stored offset for next frame
              offset.x = newDx;
              offset.y = newDy;
            }
          }
        }

        this.onPieceRotate?.(pieceIndex, this.rotatingPiece.rotation);
      }

      // Handle tray drag
      this.inputManager.handleTrayDrag(e.movementX);
    });

    // Mouse up
    canvas.addEventListener('mouseup', (e) => {
      if (this.isPanning || this.isRotatingBoard || this.isRotatingPiece) {
        document.exitPointerLock();
      }

      // If we were rotating a piece (right-click), drop it
      if (this.isRotatingPiece && this.rotatingPiece && e.button === 2) {
        const pieceIndex = (this.rotatingPiece as any).pieceIndex;
        this.rotatingPiece.zIndex = 0;

        // Reset z-index for all pieces in rotating lock group
        for (const groupPieceIndex of this.rotatingLockGroup) {
          const groupSprite = this.pieces.get(groupPieceIndex);
          if (groupSprite && groupPieceIndex !== pieceIndex) {
            groupSprite.zIndex = 0;
          }
        }

        // Only emit drop if we weren't also dragging
        if (!this.isDragging) {
          const inPanel = this.pieceInTray.get(pieceIndex) || false;
          this.onPieceDrop?.(pieceIndex, this.rotatingPiece.x, this.rotatingPiece.y, this.rotatingPiece.rotation, inPanel);
        }
        this.rotatingPiece = null;

        // Clear rotation lock group state
        this.rotatingLockGroup = [];
        this.rotationGroupOffsets.clear();
      }

      this.isPanning = false;
      this.isRotatingBoard = false;
      this.isRotatingPiece = false;
      this.inputManager.endTrayDrag();
    });

    // Window-level mouseup to catch releases outside the canvas/window
    this.handleWindowMouseUp = () => {
      if (this.isPanning || this.isRotatingBoard || this.isRotatingPiece) {
        document.exitPointerLock();
      }
      this.isPanning = false;
      this.isRotatingBoard = false;
      this.isRotatingPiece = false;
      this.inputManager.endTrayDrag();
    };
    window.addEventListener('mouseup', this.handleWindowMouseUp);

    // Touch events handled by InputManager
    canvas.addEventListener('touchstart', (e) => this.inputManager.handleTouchStart(e), { passive: false });
    canvas.addEventListener('touchmove', (e) => this.inputManager.handleTouchMove(e), { passive: false });
    canvas.addEventListener('touchend', (e) => this.inputManager.handleTouchEnd(e), { passive: false });
    canvas.addEventListener('touchcancel', (e) => this.inputManager.handleTouchEnd(e), { passive: false });
  }

  private getPieceAtScreen(screenX: number, screenY: number): Sprite | null {
    // Check tray pieces first if in tray area
    if (this.isInTray(screenY)) {
      const trayPos = this.trayPiecesContainer.toLocal(new Point(screenX, screenY));
      for (const [, sprite] of this.pieces) {
        if (this.pieceInTray.get((sprite as any).pieceIndex)) {
          const localX = trayPos.x - sprite.x;
          const localY = trayPos.y - sprite.y;
          if (sprite.hitArea && (sprite.hitArea as Polygon).contains(localX, localY)) {
            return sprite;
          }
        }
      }
      return null;
    }

    // Check board pieces
    const boardPos = this.screenToBoard({ x: screenX, y: screenY });
    for (const [, sprite] of this.pieces) {
      if (!this.pieceInTray.get((sprite as any).pieceIndex)) {
        const localX = boardPos.x - sprite.x;
        const localY = boardPos.y - sprite.y;
        if (sprite.hitArea && (sprite.hitArea as Polygon).contains(localX, localY)) {
          return sprite;
        }
      }
    }
    return null;
  }

  private zoomAtPoint(screenX: number, screenY: number, factor: number) {
    const oldScale = this.boardTransform.scale;
    const newScale = Math.max(0.25, Math.min(4, oldScale * factor));

    if (newScale === oldScale) return;

    // Get world position under cursor before scaling (using current container transform)
    const worldPos = this.boardContainer.toLocal(new Point(screenX, screenY));

    // Update scale
    this.boardTransform.scale = newScale;

    // Adjust position so worldPos stays under cursor after scaling
    this.boardTransform.x = screenX - worldPos.x * newScale;
    this.boardTransform.y = screenY - worldPos.y * newScale;

    this.applyBoardTransform();

    // Sync targets to current state
    this.targetScale = this.boardTransform.scale;
    this.targetBoardX = this.boardTransform.x;
    this.targetBoardY = this.boardTransform.y;
  }

  private smoothZoomAtPoint(screenX: number, screenY: number, factor: number) {
    const newScale = Math.max(0.25, Math.min(4, this.targetScale * factor));

    if (newScale === this.targetScale) return;

    // Compute world position under cursor using current transform
    const worldPos = this.boardContainer.toLocal(new Point(screenX, screenY));

    // Set targets - the ticker loop will lerp toward these
    this.targetScale = newScale;
    this.targetBoardX = screenX - worldPos.x * newScale;
    this.targetBoardY = screenY - worldPos.y * newScale;
  }

  private clampTrayScroll() {
    const trayPieceCount = Array.from(this.pieceInTray.values()).filter((v) => v).length;
    const maxScroll = Math.max(0, trayPieceCount * this.trayPieceSpacing - this.app.screen.width + this.trayPiecePadding * 2);
    this.trayScrollX = Math.max(0, Math.min(maxScroll, this.trayScrollX));
  }

  // Called by InputManager for tray scrolling
  scrollTray(delta: number) {
    this.trayScrollX += delta;
    this.clampTrayScroll();
    this.updateTrayPiecePositions();
    this.targetTrayScrollX = this.trayScrollX;
  }

  // Called by InputManager for mobile zoom
  zoomBoard(centerX: number, centerY: number, scaleDelta: number) {
    if (this.isInTray(centerY)) return;
    this.zoomAtPoint(centerX, centerY, scaleDelta);
  }

  // Called by InputManager for mobile pan
  panBoard(dx: number, dy: number) {
    this.boardTransform.x += dx;
    this.boardTransform.y += dy;
    this.applyBoardTransform();
    this.targetBoardX = this.boardTransform.x;
    this.targetBoardY = this.boardTransform.y;
  }

  // Called by InputManager for mobile board rotation
  rotateBoard(angleDelta: number) {
    this.boardTransform.rotation += angleDelta;
    this.applyBoardTransform();
  }

  // Called by InputManager for mobile piece rotation
  rotatePiece(angleDelta: number) {
    // Use rotatingPiece if set (touch rotation), otherwise draggedPiece
    const piece = this.rotatingPiece || this.draggedPiece;
    if (piece) {
      piece.rotation += angleDelta;
      const pieceIndex = (piece as any).pieceIndex;

      // Rotate all pieces in lock group around the rotating piece
      for (const groupPieceIndex of this.rotatingLockGroup) {
        if (groupPieceIndex !== pieceIndex) {
          const groupSprite = this.pieces.get(groupPieceIndex);
          const offset = this.rotationGroupOffsets.get(groupPieceIndex);
          if (groupSprite && offset) {
            // Rotate the offset vector by the rotation delta
            const cos = Math.cos(angleDelta);
            const sin = Math.sin(angleDelta);
            const newDx = offset.x * cos - offset.y * sin;
            const newDy = offset.x * sin + offset.y * cos;

            // Update position relative to rotating piece
            groupSprite.x = piece.x + newDx;
            groupSprite.y = piece.y + newDy;

            // Update rotation
            groupSprite.rotation += angleDelta;

            // Update stored offset for next frame
            offset.x = newDx;
            offset.y = newDy;
          }
        }
      }

      this.onPieceRotate?.(pieceIndex, piece.rotation);
    }
  }

  // Check if there's a piece at screen coordinates
  hasPieceAtScreen(screenX: number, screenY: number): boolean {
    return this.getPieceAtScreen(screenX, screenY) !== null;
  }

  // Start touch-based piece rotation (two-finger on piece)
  startTouchPieceRotation(screenX: number, screenY: number): boolean {
    const piece = this.getPieceAtScreen(screenX, screenY);
    if (piece) {
      const pieceIndex = (piece as any).pieceIndex;
      this.rotatingPiece = piece;
      piece.zIndex = 1000;

      // Get lock group and calculate offsets for rotation
      this.rotatingLockGroup = this.getPiecesInLockGroup(pieceIndex);
      this.rotationGroupOffsets.clear();

      for (const groupPieceIndex of this.rotatingLockGroup) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite && groupPieceIndex !== pieceIndex) {
          // Calculate offset from rotating piece
          const dx = groupSprite.x - piece.x;
          const dy = groupSprite.y - piece.y;
          const distance = Math.sqrt(dx * dx + dy * dy);
          const angle = Math.atan2(dy, dx);
          this.rotationGroupOffsets.set(groupPieceIndex, {
            x: dx,
            y: dy,
            angle: angle,
          });
          // Raise z-index for all pieces in group
          groupSprite.zIndex = 1000;
        }
      }

      // Grab the piece for network sync
      this.onPieceGrab?.(pieceIndex);
      return true;
    }
    return false;
  }

  // End touch-based piece rotation
  endTouchPieceRotation() {
    if (this.rotatingPiece) {
      const pieceIndex = (this.rotatingPiece as any).pieceIndex;
      this.rotatingPiece.zIndex = 0;

      // Reset z-index for all pieces in rotating lock group
      for (const groupPieceIndex of this.rotatingLockGroup) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite && groupPieceIndex !== pieceIndex) {
          groupSprite.zIndex = 0;
        }
      }

      // Drop the piece for network sync
      const inPanel = this.pieceInTray.get(pieceIndex) || false;
      this.onPieceDrop?.(pieceIndex, this.rotatingPiece.x, this.rotatingPiece.y, this.rotatingPiece.rotation, inPanel);
      this.rotatingPiece = null;

      // Clear rotation lock group state
      this.rotatingLockGroup = [];
      this.rotationGroupOffsets.clear();
    }
  }

  // Public API for socket events
  setHandlers(handlers: {
    onPieceGrab: (pieceIndex: number) => void;
    onPieceMove: (pieceIndex: number, x: number, y: number) => void;
    onPieceDrop: (pieceIndex: number, x: number, y: number, rotation: number, inPanel: boolean) => void;
    onPieceRotate?: (pieceIndex: number, rotation: number) => void;
  }) {
    this.onPieceGrab = handlers.onPieceGrab;
    this.onPieceMove = handlers.onPieceMove;
    this.onPieceDrop = handlers.onPieceDrop;
    this.onPieceRotate = handlers.onPieceRotate;
  }

  updatePiecePosition(pieceIndex: number, x: number, y: number) {
    const sprite = this.pieces.get(pieceIndex);
    if (sprite && sprite !== this.draggedPiece) {
      sprite.x = x;
      sprite.y = y;
    }
  }

  updatePieceRotation(pieceIndex: number, rotation: number) {
    const sprite = this.pieces.get(pieceIndex);
    if (sprite && sprite !== this.draggedPiece) {
      sprite.rotation = rotation;
    }
  }

  /**
   * Update lock group membership based on server broadcast
   * This is called when receiving socket events about lock group changes
   */
  updateLockGroupFromServer(lockGroup: number[]) {
    if (lockGroup.length === 0) return;

    // Find or assign a lock group ID
    // Use the first piece's current lock group ID, or create a new one
    const existingGroupId = this.pieceLockGroups.get(lockGroup[0]);
    const groupId = existingGroupId ?? Math.max(...Array.from(this.pieceLockGroups.values()).filter(g => g !== null) as number[], 0) + 1;

    // Update all pieces in the group
    this.updateLockGroup(lockGroup, groupId);

    console.log(`[lockgroup] Updated lock group ${groupId}:`, lockGroup);
  }

  /**
   * Update which container a piece is in (tray vs board)
   * Called when receiving remote piece:dropped events
   */
  updatePieceContainer(pieceIndex: number, inPanel: boolean, panelOrder: number | null) {
    const sprite = this.pieces.get(pieceIndex);
    if (!sprite) return;

    // Don't move pieces the local user is currently dragging
    if (sprite === this.draggedPiece) return;

    const currentlyInTray = this.pieceInTray.get(pieceIndex);

    // No change needed
    if (currentlyInTray === inPanel) return;

    const trayScale = this.calculateTrayScale();

    if (inPanel) {
      // Move to tray
      if (sprite.parent === this.boardContainer) {
        this.boardContainer.removeChild(sprite);
        this.trayPiecesContainer.addChild(sprite);
        this.pieceInTray.set(pieceIndex, true);

        // Position in tray based on panelOrder
        if (panelOrder !== null) {
          sprite.x = this.trayPiecePadding + panelOrder * this.trayPieceSpacing;
          sprite.y = 0;
        }

        // Animate scale: start at 1/trayScale (preserves visual size from board) → 1.0 (tray local)
        sprite.scale.set(1.0 / trayScale);
        this.animatePieceScale(pieceIndex, 1.0, 250);

        console.log('[sync] Moved piece', pieceIndex, 'to tray at order', panelOrder);
      }
    } else {
      // Move to board
      if (sprite.parent === this.trayPiecesContainer) {
        this.trayPiecesContainer.removeChild(sprite);
        this.boardContainer.addChild(sprite);
        this.pieceInTray.set(pieceIndex, false);

        // Position is already set by updatePiecePosition call

        // Animate scale from tray scale to 1.0 (board)
        sprite.scale.set(trayScale);
        this.animatePieceScale(pieceIndex, 1.0, 250);

        console.log('[sync] Moved piece', pieceIndex, 'to board');
      }
    }
  }

  // Cursor presence methods - positions in board space
  addCursor(playerId: string, displayName: string) {
    if (this.cursors.has(playerId)) return;

    const cursorContainer = new Container();
    cursorContainer.visible = false;

    const cursorDot = new Graphics();
    cursorDot.circle(0, 0, 8);
    cursorDot.fill({ color: 0x4fc3f7, alpha: 0.8 });

    const label = new Text({
      text: displayName,
      style: new TextStyle({
        fontSize: 12,
        fill: 0xffffff,
        fontFamily: 'sans-serif',
      }),
    });
    label.y = 12;
    label.anchor.set(0.5, 0);

    cursorContainer.addChild(cursorDot);
    cursorContainer.addChild(label);

    this.boardContainer.addChild(cursorContainer);
    this.cursors.set(playerId, { sprite: cursorContainer, label });
  }

  updateCursor(playerId: string, x: number, y: number) {
    const cursor = this.cursors.get(playerId);
    if (!cursor) return;

    // Positions are in board space
    cursor.sprite.x = x;
    cursor.sprite.y = y;
    cursor.sprite.visible = true;
  }

  removeCursor(playerId: string) {
    const cursor = this.cursors.get(playerId);
    if (!cursor) return;

    this.boardContainer.removeChild(cursor.sprite);
    this.cursors.delete(playerId);
  }

  // Get current cursor position in board space (for broadcasting)
  getLocalCursorBoardPosition(screenX: number, screenY: number): Point | null {
    if (this.isInTray(screenY)) return null;
    return this.screenToBoard({ x: screenX, y: screenY });
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener('resize', this.handleResize);
    if (this.handleWindowMouseUp) {
      window.removeEventListener('mouseup', this.handleWindowMouseUp);
    }
    if (this.initialized) {
      try {
        this.app.ticker.stop();
      } catch { /* ignore */ }
      try {
        // Don't destroy the canvas (false) - React owns it
        this.app.destroy(false, { children: true, texture: true });
      } catch (err) {
        console.warn('[game] Error during destroy:', err);
      }
    }
  }
}
