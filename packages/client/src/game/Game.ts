// packages/client/src/game/Game.ts
import { Application, Container, Sprite, Texture, Rectangle, Graphics, Text, TextStyle, ColorMatrixFilter, Point, Polygon, Filter } from 'pixi.js';
import { OutlineFilter, ShockwaveFilter } from 'pixi-filters';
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
  private trayVisible = true;
  private targetTrayY = 0;
  private trayToggleButton!: Container;
  private trayToggleLabel!: Text;
  private trayToggleHeight = 24;

  // Drag state
  private isDragging = false;
  private draggedPiece: Sprite | null = null;
  private dragOffset = { x: 0, y: 0 };
  private dragStartedInTray = false;
  private draggedLockGroup: number[] = [];
  private lockGroupOffsets: Map<number, { x: number; y: number }> = new Map();

  // Snap outline filters applied directly to piece sprites
  private outlineFilterGreen!: OutlineFilter;
  private outlineFilterCyan!: OutlineFilter;
  private pieceOutlineState: Map<number, 'green' | 'cyan' | null> = new Map();

  // Pen rotation arc UI
  private rotationArcContainer: Container | null = null;
  private arcDot: Graphics | null = null;
  private arcRadius = 0;
  arcFingerRotating = false; // public so InputManager can check
  private arcLastAngle = 0;
  private arcTouchHandler: ((e: TouchEvent) => void) | null = null;
  private arcTouchMoveHandler: ((e: TouchEvent) => void) | null = null;
  private arcTouchEndHandler: ((e: TouchEvent) => void) | null = null;
  arcActive = false; // public: true when pen arc is showing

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
  private onPieceMove?: (pieceIndex: number, x: number, y: number, groupPositions?: { pieceIndex: number; x: number; y: number }[]) => void;
  private onPieceDrop?: (pieceIndex: number, x: number, y: number, rotation: number, inPanel: boolean) => void;
  private onPieceRotate?: (pieceIndex: number, rotation: number) => void;
  private onProgressUpdate?: (placed: number, total: number) => void;
  private onTrayShuffle?: (order: number[]) => void;
  private onTrayToggle?: (visible: boolean) => void;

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

      // Smooth tray slide (show/hide)
      const dty = this.targetTrayY - this.trayContainer.y;
      if (Math.abs(dty) > 0.5) {
        this.trayContainer.y += dty * lerp;
      } else if (Math.abs(dty) > 0) {
        this.trayContainer.y = this.targetTrayY;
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

    // Outline filters for snap glow (applied directly to piece sprites)
    this.outlineFilterGreen = new OutlineFilter({
      thickness: 1.5,
      color: 0x66ff99,
      alpha: 0.6,
      quality: 0.3,
    });
    this.outlineFilterCyan = new OutlineFilter({
      thickness: 1.5,
      color: 0x4fc3f7,
      alpha: 0.6,
      quality: 0.3,
    });

    // Tray container - fixed to bottom
    this.trayContainer = new Container();
    this.app.stage.addChild(this.trayContainer);

    // Tray background
    this.trayBackground = new Graphics();
    this.trayContainer.addChild(this.trayBackground);

    // Tray pieces container (for scrolling)
    this.trayPiecesContainer = new Container();
    this.trayContainer.addChild(this.trayPiecesContainer);

    // Tray toggle button (sits at top of tray container)
    this.trayToggleButton = new Container();
    this.trayToggleButton.eventMode = 'static';
    this.trayToggleButton.cursor = 'pointer';
    this.trayToggleButton.zIndex = 10;

    const toggleBg = new Graphics();
    toggleBg.roundRect(-30, -this.trayToggleHeight, 60, this.trayToggleHeight, 6);
    toggleBg.fill({ color: 0x161628, alpha: 0.95 });
    toggleBg.roundRect(-30, -this.trayToggleHeight, 60, this.trayToggleHeight, 6);
    toggleBg.stroke({ color: 0x4fc3f7, alpha: 0.5, width: 1 });
    this.trayToggleButton.addChild(toggleBg);

    this.trayToggleLabel = new Text({
      text: '\u25BC',
      style: new TextStyle({
        fontSize: 12,
        fill: 0x4fc3f7,
        fontFamily: 'sans-serif',
      }),
    });
    this.trayToggleLabel.anchor.set(0.5);
    this.trayToggleLabel.y = -this.trayToggleHeight / 2;
    this.trayToggleButton.addChild(this.trayToggleLabel);

    this.trayToggleButton.on('pointerdown', (e) => {
      e.stopPropagation();
      this.toggleTray();
    });

    this.trayContainer.addChild(this.trayToggleButton);

    // Initial tray render
    this.renderTrayBackground();
  }

  private renderTrayBackground() {
    const width = this.app.screen.width;
    const height = this.app.screen.height;

    this.trayBackground.clear();

    // Semi-transparent dark background
    this.trayBackground.rect(0, height - this.trayHeight, width, this.trayHeight);
    this.trayBackground.fill({ color: 0x161628, alpha: 0.9 });

    // Top border
    this.trayBackground.rect(0, height - this.trayHeight, width, 2);
    this.trayBackground.fill({ color: 0x4fc3f7, alpha: 0.5 });

    // Position tray pieces container
    this.trayPiecesContainer.y = height - this.trayHeight / 2;

    // Position toggle button centered at top of tray
    this.trayToggleButton.x = width / 2;
    this.trayToggleButton.y = height - this.trayHeight;

    // Set targetTrayY based on current visibility
    this.targetTrayY = this.trayVisible ? 0 : this.trayHeight;
    this.trayContainer.y = this.targetTrayY;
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
    if (!this.trayVisible) return false;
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
        sprite.x = pieceState.x;
        sprite.y = pieceState.y;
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

    // Draw snap overlay for any already-snapped pieces
    this.updateSnapOverlay();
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

    // Emit new order to server
    const order = trayPieces.map(p => p.pieceIndex);
    this.onTrayShuffle?.(order);
  }

  /**
   * Apply a tray order received from another player
   */
  applyTrayOrder(order: number[]) {
    for (let i = 0; i < order.length; i++) {
      const sprite = this.pieces.get(order[i]);
      if (sprite && this.pieceInTray.get(order[i])) {
        sprite.x = this.trayPiecePadding + i * this.trayPieceSpacing;
        sprite.y = 0;
      }
    }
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

  /**
   * Update snap glow using shadow-only sprite copies below pieces.
   * Shadow sprites follow piece positions and use DropShadowFilter with shadowOnly.
   * - Green glow: pieces at their absolute correct position
   * - Cyan glow: pieces in a lock group (2+ members) but not all at correct position
   */
  updateSnapOverlay() {
    if (!this.stencil) return;

    const pieces = this.stencil.pieces;
    const THRESHOLD = 0.5;

    // Find which pieces are at their absolute correct position
    const snappedSet = new Set<number>();
    for (const [pieceIndex, sprite] of this.pieces) {
      if (this.pieceInTray.get(pieceIndex)) continue;
      const piece = pieces[pieceIndex];
      if (!piece) continue;

      const dx = sprite.x - piece.centroid.x;
      const dy = sprite.y - piece.centroid.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const rotDiff = Math.abs(sprite.rotation % (Math.PI * 2));
      const rotDiffWrapped = Math.min(rotDiff, Math.PI * 2 - rotDiff);

      if (dist < THRESHOLD && rotDiffWrapped < 0.01) {
        snappedSet.add(pieceIndex);
      }
    }

    this.onProgressUpdate?.(snappedSet.size, pieces.length);

    // Build lock groups: map groupId -> set of piece indices
    const lockGroups = new Map<number, Set<number>>();
    for (const [pieceIndex, groupId] of this.pieceLockGroups) {
      if (groupId == null) continue;
      if (!lockGroups.has(groupId)) lockGroups.set(groupId, new Set());
      lockGroups.get(groupId)!.add(pieceIndex);
    }

    // Determine which pieces are in non-absolute lock groups (2+ members, not all snapped)
    const cyanPieces = new Set<number>();
    for (const [, members] of lockGroups) {
      if (members.size < 2) continue;
      let allSnapped = true;
      for (const idx of members) {
        if (!snappedSet.has(idx)) { allSnapped = false; break; }
      }
      if (!allSnapped) {
        for (const idx of members) {
          cyanPieces.add(idx);
        }
      }
    }

    // Apply outline filters directly to piece sprites
    for (const [pieceIndex] of this.pieces) {
      if (this.pieceInTray.get(pieceIndex)) {
        this.pieceOutlineState.set(pieceIndex, null);
        continue;
      }

      if (snappedSet.has(pieceIndex)) {
        this.pieceOutlineState.set(pieceIndex, 'green');
      } else if (cyanPieces.has(pieceIndex)) {
        this.pieceOutlineState.set(pieceIndex, 'cyan');
      } else {
        this.pieceOutlineState.set(pieceIndex, null);
      }

      // Apply filter (preserving hover filter if present)
      this.applyPieceFilters(pieceIndex);
    }
  }

  private applyPieceFilters(pieceIndex: number) {
    const sprite = this.pieces.get(pieceIndex);
    if (!sprite) return;
    const outlineState = this.pieceOutlineState.get(pieceIndex);
    if (outlineState === 'green') {
      sprite.filters = [this.outlineFilterGreen];
    } else if (outlineState === 'cyan') {
      sprite.filters = [this.outlineFilterCyan];
    } else {
      sprite.filters = [];
    }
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
        const pi = (sprite as any).pieceIndex;
        const outline = this.pieceOutlineState.get(pi);
        const outlineFilter = outline === 'green' ? this.outlineFilterGreen : outline === 'cyan' ? this.outlineFilterCyan : null;
        sprite.filters = outlineFilter ? [hoverFilter, outlineFilter] : [hoverFilter];

        // Debug mode: highlight pieces with matching edges
        if (this.debugMode) {
          const matchingPieces = this.getPiecesWithMatchingEdges(pi);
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
        const pi = (sprite as any).pieceIndex;
        this.applyPieceFilters(pi);

        // Debug mode: clear matching piece highlights
        if (this.debugMode) {
          const matchingPieces = this.getPiecesWithMatchingEdges(pi);
          for (const matchIdx of matchingPieces) {
            this.applyPieceFilters(matchIdx);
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

      // Show rotation arc for pen input
      if (e.pointerType === 'pen') {
        this.showRotationArc(sprite);
      }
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

      // Update rotation arc position to follow piece
      this.updateRotationArcPosition();

      // Build group positions for broadcasting
      let groupPositions: { pieceIndex: number; x: number; y: number }[] | undefined;
      if (this.draggedLockGroup.length > 1) {
        groupPositions = this.draggedLockGroup.map((idx) => {
          const s = this.pieces.get(idx)!;
          return { pieceIndex: idx, x: s.x, y: s.y };
        });
      }

      this.onPieceMove?.(pieceIndex, sprite.x, sprite.y, groupPositions);
    });

    const handleDrop = () => {
      if (this.draggedPiece !== sprite) return;

      const pieceIndex = (sprite as any).pieceIndex;
      const inTray = this.pieceInTray.get(pieceIndex);

      this.isDragging = false;
      this.hideRotationArc();
      sprite.cursor = 'grab';
      sprite.zIndex = 0;
      this.applyPieceFilters(pieceIndex);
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

  private showRotationArc(piece: Sprite) {
    this.hideRotationArc();

    const pieceIndex = (piece as any).pieceIndex;
    const stencilPiece = this.stencil?.pieces[pieceIndex];
    if (!stencilPiece) return;

    const radius = Math.max(stencilPiece.bounds.w, stencilPiece.bounds.h) * 0.7;
    this.arcRadius = radius;

    const container = new Container();
    container.zIndex = 1001;
    container.eventMode = 'none';

    // Draw full circle arc
    const arc = new Graphics();
    arc.circle(0, 0, radius);
    arc.stroke({ width: 6, color: 0xffffff, alpha: 0.25 });
    container.addChild(arc);

    // Dot indicator (hidden until finger touches)
    const dot = new Graphics();
    dot.circle(0, 0, 14);
    dot.fill({ color: 0xffffff, alpha: 0.7 });
    dot.visible = false;
    container.addChild(dot);
    this.arcDot = dot;

    // Add arc to stage in screen space so it works for both board and tray pieces
    const pieceGlobal = piece.getGlobalPosition();
    container.x = pieceGlobal.x;
    container.y = pieceGlobal.y;
    // Scale the arc to match the board/tray scale so it looks right
    const parentScale = piece.parent?.worldTransform?.a ?? 1;
    container.scale.set(Math.abs(parentScale));
    this.app.stage.addChild(container);
    this.rotationArcContainer = container;

    // Setup canvas-level touch handlers for finger rotation
    const canvas = this.app.canvas;

    const getAngleFromTouch = (touch: Touch): number => {
      const rect = canvas.getBoundingClientRect();
      const screenX = touch.clientX - rect.left;
      const screenY = touch.clientY - rect.top;
      // Angle from piece screen position to finger screen position
      const pg = piece.getGlobalPosition();
      return Math.atan2(screenY - pg.y, screenX - pg.x);
    };

    // Store lock group offsets at rotation start for accurate group rotation
    let groupStartOffsets: Map<number, { dist: number; angle: number; startRot: number }> = new Map();
    let pieceStartRotation = 0;

    this.arcTouchHandler = (e: TouchEvent) => {
      // Only respond to finger touches, not pen
      for (const touch of Array.from(e.changedTouches)) {
        if ((touch as any).touchType === 'stylus') continue;

        const angle = getAngleFromTouch(touch);
        this.arcLastAngle = angle;
        this.arcFingerRotating = true;
        pieceStartRotation = piece.rotation;

        // Snapshot lock group offsets
        groupStartOffsets.clear();
        const pi = (piece as any).pieceIndex;
        const lockGroup = this.getPiecesInLockGroup(pi);
        for (const gpi of lockGroup) {
          if (gpi !== pi) {
            const gs = this.pieces.get(gpi);
            if (gs) {
              const dx = gs.x - piece.x;
              const dy = gs.y - piece.y;
              groupStartOffsets.set(gpi, {
                dist: Math.sqrt(dx * dx + dy * dy),
                angle: Math.atan2(dy, dx),
                startRot: gs.rotation,
              });
            }
          }
        }

        // Show dot on arc
        dot.visible = true;
        dot.x = Math.cos(angle) * radius;
        dot.y = Math.sin(angle) * radius;

        this.onPieceGrab?.(pi);
        break;
      }
    };

    this.arcTouchMoveHandler = (e: TouchEvent) => {
      if (!this.arcFingerRotating) return;

      for (const touch of Array.from(e.changedTouches)) {
        if ((touch as any).touchType === 'stylus') continue;

        const angle = getAngleFromTouch(touch);

        // Calculate delta with wrapping
        let delta = angle - this.arcLastAngle;
        if (delta > Math.PI) delta -= Math.PI * 2;
        if (delta < -Math.PI) delta += Math.PI * 2;

        piece.rotation += delta;
        this.arcLastAngle = angle;

        // Move dot on arc
        dot.x = Math.cos(angle) * radius;
        dot.y = Math.sin(angle) * radius;

        // Rotate lock group
        const totalDelta = piece.rotation - pieceStartRotation;
        const pi = (piece as any).pieceIndex;
        for (const [gpi, offset] of groupStartOffsets) {
          const gs = this.pieces.get(gpi);
          if (gs) {
            const newAngle = offset.angle + totalDelta;
            gs.x = piece.x + offset.dist * Math.cos(newAngle);
            gs.y = piece.y + offset.dist * Math.sin(newAngle);
            gs.rotation = offset.startRot + totalDelta;
          }
        }

        this.onPieceRotate?.(pi, piece.rotation);
        break;
      }
    };

    this.arcTouchEndHandler = (e: TouchEvent) => {
      if (!this.arcFingerRotating) return;

      for (const touch of Array.from(e.changedTouches)) {
        if ((touch as any).touchType === 'stylus') continue;

        this.arcFingerRotating = false;
        dot.visible = false;

        // Drop piece for network sync
        const pi = (piece as any).pieceIndex;
        const inPanel = this.pieceInTray.get(pi) || false;
        this.onPieceDrop?.(pi, piece.x, piece.y, piece.rotation, inPanel);
        break;
      }
    };

    this.arcActive = true;
    canvas.addEventListener('touchstart', this.arcTouchHandler, { passive: false });
    canvas.addEventListener('touchmove', this.arcTouchMoveHandler, { passive: false });
    canvas.addEventListener('touchend', this.arcTouchEndHandler);
    canvas.addEventListener('touchcancel', this.arcTouchEndHandler);
  }

  private hideRotationArc() {
    if (this.rotationArcContainer) {
      this.rotationArcContainer.destroy({ children: true });
      this.rotationArcContainer = null;
      this.arcDot = null;
    }
    this.arcActive = false;
    if (this.arcTouchHandler) {
      const canvas = this.app.canvas;
      canvas.removeEventListener('touchstart', this.arcTouchHandler);
      canvas.removeEventListener('touchmove', this.arcTouchMoveHandler!);
      canvas.removeEventListener('touchend', this.arcTouchEndHandler!);
      canvas.removeEventListener('touchcancel', this.arcTouchEndHandler!);
      this.arcTouchHandler = null;
      this.arcTouchMoveHandler = null;
      this.arcTouchEndHandler = null;
    }
    this.arcFingerRotating = false;
  }

  private updateRotationArcPosition() {
    if (this.rotationArcContainer && this.draggedPiece) {
      const pg = this.draggedPiece.getGlobalPosition();
      this.rotationArcContainer.x = pg.x;
      this.rotationArcContainer.y = pg.y;
    }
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
        const maxScroll = this.getTrayMaxScroll();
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
        const dy = e.movementY;
        const rotDelta = (dx - dy) * 0.005;

        // Get the local (world) position under the rotation pivot (where user right-clicked)
        const pivotLocal = this.boardContainer.toLocal(new Point(this.panStart.x, this.panStart.y));

        // Apply rotation
        this.boardTransform.rotation += rotDelta;

        // Adjust translation so the pivot point stays under the cursor
        const cos = Math.cos(this.boardTransform.rotation);
        const sin = Math.sin(this.boardTransform.rotation);
        const s = this.boardTransform.scale;
        this.boardTransform.x = this.panStart.x - (pivotLocal.x * cos - pivotLocal.y * sin) * s;
        this.boardTransform.y = this.panStart.y - (pivotLocal.x * sin + pivotLocal.y * cos) * s;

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

    // Adjust position so worldPos stays under cursor after scaling (accounting for rotation)
    const cos = Math.cos(this.boardTransform.rotation);
    const sin = Math.sin(this.boardTransform.rotation);
    const scaledX = worldPos.x * newScale;
    const scaledY = worldPos.y * newScale;
    this.boardTransform.x = screenX - (scaledX * cos - scaledY * sin);
    this.boardTransform.y = screenY - (scaledX * sin + scaledY * cos);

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

    // Set targets - the ticker loop will lerp toward these (accounting for rotation)
    this.targetScale = newScale;
    const cos = Math.cos(this.boardTransform.rotation);
    const sin = Math.sin(this.boardTransform.rotation);
    const scaledX = worldPos.x * newScale;
    const scaledY = worldPos.y * newScale;
    this.targetBoardX = screenX - (scaledX * cos - scaledY * sin);
    this.targetBoardY = screenY - (scaledX * sin + scaledY * cos);
  }

  private getTrayMaxScroll(): number {
    const trayPieceCount = Array.from(this.pieceInTray.values()).filter((v) => v).length;
    const trayScale = this.calculateTrayScale();
    return Math.max(0, (trayPieceCount * this.trayPieceSpacing + this.trayPiecePadding * 2) * trayScale - this.app.screen.width);
  }

  private clampTrayScroll() {
    const maxScroll = this.getTrayMaxScroll();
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

  zoomBoardTo(centerX: number, centerY: number, absoluteScale: number) {
    if (this.isInTray(centerY)) return;
    const clamped = Math.max(0.25, Math.min(4, absoluteScale));
    const factor = clamped / this.boardTransform.scale;
    if (Math.abs(factor - 1) > 0.0001) {
      this.zoomAtPoint(centerX, centerY, factor);
    }
  }

  getBoardScale(): number {
    return this.boardTransform.scale;
  }

  getBoardTransform() {
    return { ...this.boardTransform };
  }

  setBoardTransform(x: number, y: number, scale: number, rotation: number) {
    this.boardTransform.x = x;
    this.boardTransform.y = y;
    this.boardTransform.scale = scale;
    this.boardTransform.rotation = rotation;
    this.applyBoardTransform();
    this.targetScale = scale;
    this.targetBoardX = x;
    this.targetBoardY = y;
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
  // Rotate piece around a screen-space center (finger centroid)
  rotatePieceAroundScreen(angleDelta: number, screenCenterX: number, screenCenterY: number) {
    const piece = this.rotatingPiece || this.draggedPiece;
    if (!piece) return;

    const pieceIndex = (piece as any).pieceIndex;
    const isRotating = !!this.rotatingPiece;
    const lockGroup = isRotating ? this.rotatingLockGroup : this.draggedLockGroup;

    // Convert screen center to board-local coordinates
    const boardCenter = this.boardContainer.toLocal({ x: screenCenterX, y: screenCenterY });

    const cos = Math.cos(angleDelta);
    const sin = Math.sin(angleDelta);

    // Rotate each piece in the lock group around the board-space center
    for (const gpi of lockGroup) {
      const s = this.pieces.get(gpi);
      if (!s) continue;

      const dx = s.x - boardCenter.x;
      const dy = s.y - boardCenter.y;
      s.x = boardCenter.x + dx * cos - dy * sin;
      s.y = boardCenter.y + dx * sin + dy * cos;
      s.rotation += angleDelta;
    }

    // Update rotation group offsets so resumeDrag works correctly
    for (const gpi of lockGroup) {
      if (gpi !== pieceIndex) {
        const offset = this.rotationGroupOffsets.get(gpi);
        const gs = this.pieces.get(gpi);
        if (offset && gs) {
          offset.x = gs.x - piece.x;
          offset.y = gs.y - piece.y;
        }
      }
    }

    this.onPieceRotate?.(pieceIndex, piece.rotation);
  }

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

  // Called by InputManager for moving a piece during touch gestures
  movePiece(screenDx: number, screenDy: number) {
    // Use rotating piece or dragged piece
    const piece = this.rotatingPiece || this.draggedPiece;
    if (!piece) return;

    const isRotating = !!this.rotatingPiece;
    const lockGroup = isRotating ? this.rotatingLockGroup : this.draggedLockGroup;

    // Convert screen-space delta to board-space delta (account for board rotation and scale)
    const cos = Math.cos(-this.boardTransform.rotation);
    const sin = Math.sin(-this.boardTransform.rotation);
    const scale = this.boardTransform.scale;
    const boardDx = (screenDx * cos - screenDy * sin) / scale;
    const boardDy = (screenDx * sin + screenDy * cos) / scale;

    const pieceIndex = (piece as any).pieceIndex;

    // Move the piece and all lock group members
    piece.x += boardDx;
    piece.y += boardDy;

    for (const groupPieceIndex of lockGroup) {
      if (groupPieceIndex !== pieceIndex) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite) {
          groupSprite.x += boardDx;
          groupSprite.y += boardDy;
        }
      }
    }

    // Broadcast movement
    this.onPieceMove?.(pieceIndex, piece.x, piece.y,
      lockGroup.length > 1
        ? lockGroup.map(idx => {
            const s = this.pieces.get(idx)!;
            return { pieceIndex: idx, x: s.x, y: s.y };
          })
        : undefined
    );
  }

  // Check if the user is currently dragging a piece
  isDraggingPiece(): boolean {
    return this.isDragging;
  }

  // End a resumed drag (drop the piece where it is)
  endDrag() {
    if (!this.isDragging || !this.draggedPiece) return;
    this.hideRotationArc();

    const sprite = this.draggedPiece;
    const pieceIndex = (sprite as any).pieceIndex;

    sprite.cursor = 'grab';
    sprite.zIndex = 0;
    this.applyPieceFilters(pieceIndex);
    this.boardContainer.zIndex = 0;

    for (const groupPieceIndex of this.draggedLockGroup) {
      const groupSprite = this.pieces.get(groupPieceIndex);
      if (groupSprite && groupPieceIndex !== pieceIndex) {
        groupSprite.zIndex = 0;
      }
    }

    const inPanel = this.pieceInTray.get(pieceIndex) || false;
    this.onPieceDrop?.(pieceIndex, sprite.x, sprite.y, sprite.rotation, inPanel);

    this.isDragging = false;
    this.draggedPiece = null;
    this.draggedLockGroup = [];
    this.lockGroupOffsets.clear();
  }

  // Resume dragging a piece after two-finger rotation ends
  resumeDrag(pieceIndex: number, screenX: number, screenY: number) {
    const sprite = this.pieces.get(pieceIndex);
    if (!sprite) return;

    this.isDragging = true;
    this.draggedPiece = sprite;
    this.dragStartedInTray = this.pieceInTray.get(pieceIndex) || false;
    sprite.cursor = 'grabbing';
    sprite.zIndex = 1000;
    this.boardContainer.zIndex = 10;

    // Compute drag offset so piece doesn't jump to cursor
    const container = this.dragStartedInTray ? this.trayPiecesContainer : this.boardContainer;
    const localPos = container.toLocal(new Point(screenX, screenY));
    this.dragOffset.x = localPos.x - sprite.x;
    this.dragOffset.y = localPos.y - sprite.y;

    // Rebuild lock group offsets
    this.draggedLockGroup = this.getPiecesInLockGroup(pieceIndex);
    this.lockGroupOffsets.clear();
    for (const groupPieceIndex of this.draggedLockGroup) {
      const groupSprite = this.pieces.get(groupPieceIndex);
      if (groupSprite && groupPieceIndex !== pieceIndex) {
        this.lockGroupOffsets.set(groupPieceIndex, {
          x: groupSprite.x - sprite.x,
          y: groupSprite.y - sprite.y,
        });
        groupSprite.zIndex = 1000;
      }
    }

    // Re-grab for network sync
    this.onPieceGrab?.(pieceIndex);
  }

  // Cancel an active piece drag (used when transitioning to two-finger rotation)
  // Returns the pieceIndex that was being dragged, or null
  cancelDrag(): number | null {
    if (!this.isDragging || !this.draggedPiece) return null;
    this.hideRotationArc();
    const pieceIndex = (this.draggedPiece as any).pieceIndex;

    this.draggedPiece.cursor = 'grab';
    this.draggedPiece.zIndex = 0;
    this.applyPieceFilters(pieceIndex);
    this.boardContainer.zIndex = 0;

    // Reset z-index for all pieces in lock group
    for (const groupPieceIndex of this.draggedLockGroup) {
      if (groupPieceIndex !== pieceIndex) {
        const groupSprite = this.pieces.get(groupPieceIndex);
        if (groupSprite) groupSprite.zIndex = 0;
      }
    }

    this.isDragging = false;
    this.draggedPiece = null;
    this.draggedLockGroup = [];
    this.lockGroupOffsets.clear();
    return pieceIndex;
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

  // Start touch-based piece rotation by pieceIndex (when we already know which piece)
  startTouchPieceRotationByIndex(pieceIndex: number): boolean {
    const piece = this.pieces.get(pieceIndex);
    if (!piece) return false;

    this.rotatingPiece = piece;
    piece.zIndex = 1000;

    this.rotatingLockGroup = this.getPiecesInLockGroup(pieceIndex);
    this.rotationGroupOffsets.clear();

    for (const groupPieceIndex of this.rotatingLockGroup) {
      const groupSprite = this.pieces.get(groupPieceIndex);
      if (groupSprite && groupPieceIndex !== pieceIndex) {
        const dx = groupSprite.x - piece.x;
        const dy = groupSprite.y - piece.y;
        this.rotationGroupOffsets.set(groupPieceIndex, {
          x: dx,
          y: dy,
          angle: Math.atan2(dy, dx),
        });
        groupSprite.zIndex = 1000;
      }
    }

    // Piece was already grabbed during the drag, no need to re-grab
    return true;
  }

  // End touch-based piece rotation. Returns pieceIndex if a piece was being rotated.
  endTouchPieceRotation(): number | null {
    if (!this.rotatingPiece) return null;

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

    return pieceIndex;
  }

  // Tray toggle
  toggleTray() {
    this.trayVisible = !this.trayVisible;
    this.targetTrayY = this.trayVisible ? 0 : this.trayHeight;
    this.trayToggleLabel.text = this.trayVisible ? '\u25BC' : '\u25B2';
    this.onTrayToggle?.(this.trayVisible);
  }

  isTrayVisible(): boolean {
    return this.trayVisible;
  }

  // Public API for socket events
  setHandlers(handlers: {
    onPieceGrab: (pieceIndex: number) => void;
    onPieceMove: (pieceIndex: number, x: number, y: number, groupPositions?: { pieceIndex: number; x: number; y: number }[]) => void;
    onPieceDrop: (pieceIndex: number, x: number, y: number, rotation: number, inPanel: boolean) => void;
    onPieceRotate?: (pieceIndex: number, rotation: number) => void;
    onTrayShuffle?: (order: number[]) => void;
    onProgressUpdate?: (placed: number, total: number) => void;
    onTrayToggle?: (visible: boolean) => void;
  }) {
    this.onPieceGrab = handlers.onPieceGrab;
    this.onPieceMove = handlers.onPieceMove;
    this.onPieceDrop = handlers.onPieceDrop;
    this.onPieceRotate = handlers.onPieceRotate;
    this.onTrayShuffle = handlers.onTrayShuffle;
    this.onProgressUpdate = handlers.onProgressUpdate;
    this.onTrayToggle = handlers.onTrayToggle;
  }

  raisePieces(pieceIndices: number[]) {
    for (const idx of pieceIndices) {
      const sprite = this.pieces.get(idx);
      if (sprite && sprite !== this.draggedPiece) {
        sprite.zIndex = 999;
      }
    }
  }

  lowerPieces(pieceIndices: number[]) {
    for (const idx of pieceIndices) {
      const sprite = this.pieces.get(idx);
      if (sprite && sprite !== this.draggedPiece) {
        sprite.zIndex = 0;
      }
    }
  }

  updatePiecePosition(pieceIndex: number, x: number, y: number) {
    const sprite = this.pieces.get(pieceIndex);
    if (sprite && sprite !== this.draggedPiece) {
      sprite.x = x;
      sprite.y = y;
    }
  }

  /**
   * Apply exact positions for all pieces in a lock group (from server).
   * This is the authoritative way to sync group positions.
   */
  applyGroupPositions(positions: { pieceIndex: number; x: number; y: number; rotation: number }[]) {
    for (const pos of positions) {
      const sprite = this.pieces.get(pos.pieceIndex);
      if (sprite && sprite !== this.draggedPiece) {
        sprite.x = pos.x;
        sprite.y = pos.y;
        sprite.rotation = pos.rotation;
      }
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
   * Play a shockwave effect centered on the given lock group pieces
   */
  playSnapShockwave(lockGroup: number[]) {
    if (lockGroup.length === 0) return;

    // Compute centroid of the lock group pieces in board space
    let cx = 0, cy = 0, count = 0;
    for (const pieceIndex of lockGroup) {
      const sprite = this.pieces.get(pieceIndex);
      if (sprite && !this.pieceInTray.get(pieceIndex)) {
        cx += sprite.x;
        cy += sprite.y;
        count++;
      }
    }
    if (count === 0) return;
    cx /= count;
    cy /= count;

    // Convert board-local centroid to screen coordinates
    const screenPos = this.boardContainer.toGlobal(new Point(cx, cy));

    const shockwave = new ShockwaveFilter({
      center: { x: screenPos.x, y: screenPos.y },
      speed: 400,
      amplitude: 15,
      wavelength: 120,
      brightness: 1.2,
      radius: -1,
      time: 0,
    });

    // Add to boardContainer filters
    const existing = (this.boardContainer.filters as Filter[] | null) ?? [];
    this.boardContainer.filters = [...existing, shockwave];

    const ticker = this.app.ticker;
    const onTick = () => {
      shockwave.time += ticker.deltaMS / 1000;
      if (shockwave.time > 0.8) {
        ticker.remove(onTick);
        const filters = (this.boardContainer.filters as Filter[] | null) ?? [];
        this.boardContainer.filters = filters.filter(f => f !== shockwave);
      }
    };
    ticker.add(onTick);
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
        this.redistributeTrayPieces();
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
        this.redistributeTrayPieces();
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
