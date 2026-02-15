// packages/client/src/game/InputManager.ts

export type GestureType = 'none' | 'drag' | 'piece-drag' | 'pinch' | 'rotate' | 'pan' | 'tray-scroll';

interface TouchState {
  id: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

interface Game {
  isInTray(screenY: number): boolean;
  getTrayBounds(): { y: number; height: number };
  scrollTray(delta: number): void;
  zoomBoard(centerX: number, centerY: number, scaleDelta: number): void;
  zoomBoardTo(centerX: number, centerY: number, absoluteScale: number): void;
  getBoardScale(): number;
  getBoardTransform(): { x: number; y: number; scale: number; rotation: number };
  setBoardTransform(x: number, y: number, scale: number, rotation: number): void;
  panBoard(dx: number, dy: number): void;
  rotateBoard(angleDelta: number): void;
  rotatePiece(angleDelta: number): void;
  rotatePieceAroundScreen(angleDelta: number, screenCenterX: number, screenCenterY: number): void;
  movePiece(dx: number, dy: number): void;
  hasPieceAtScreen(screenX: number, screenY: number): boolean;
  isDraggingPiece(): boolean;
  cancelDrag(): number | null;  // returns pieceIndex that was being dragged
  resumeDrag(pieceIndex: number, screenX: number, screenY: number): void;
  endDrag(): void;
  startTouchPieceRotation(screenX: number, screenY: number): boolean;
  startTouchPieceRotationByIndex(pieceIndex: number): boolean;
  endTouchPieceRotation(): number | null;
  arcActive: boolean;
  arcFingerRotating: boolean;
}

export class InputManager {
  private canvas: HTMLCanvasElement;
  private game: Game;

  // Touch state
  private activeTouches: Map<number, TouchState> = new Map();
  private initialPinchDistance = 0;
  private initialPinchAngle = 0;
  private lastPinchDistance = 0;
  private lastPinchAngle = 0;
  private initialBoardScale = 1;
  private initialBoardX = 0;
  private initialBoardY = 0;
  private initialBoardRotation = 0;
  private initialPinchCenter = { x: 0, y: 0 };

  // Tray drag state
  private isTrayDragging = false;
  private trayDragStartX = 0;

  // Gesture detection
  private currentGesture: GestureType = 'none';
  private gestureStartTouches: TouchState[] = [];
  private isRotatingPieceTouch = false;
  private pieceZoomActive = false; // true once pinch exceeds deadzone during piece rotation

  constructor(canvas: HTMLCanvasElement, game: Game) {
    this.canvas = canvas;
    this.game = game;
  }

  // Desktop tray drag handling
  startTrayDrag(screenX: number) {
    this.isTrayDragging = true;
    this.trayDragStartX = screenX;
  }

  handleTrayDrag(movementX: number) {
    if (this.isTrayDragging) {
      this.game.scrollTray(-movementX);
    }
  }

  endTrayDrag() {
    this.isTrayDragging = false;
  }

  // Touch event handlers
  handleTouchStart(e: TouchEvent) {
    e.preventDefault();

    // Skip if pen arc is handling finger rotation
    if (this.game.arcActive && this.game.arcFingerRotating) return;

    const rect = this.canvas.getBoundingClientRect();

    for (const touch of Array.from(e.changedTouches)) {
      const x = touch.clientX - rect.left;
      const y = touch.clientY - rect.top;

      this.activeTouches.set(touch.identifier, {
        id: touch.identifier,
        startX: x,
        startY: y,
        currentX: x,
        currentY: y,
      });
    }

    // Detect gesture based on touch count
    this.detectGesture();
  }

  handleTouchMove(e: TouchEvent) {
    e.preventDefault();

    // Skip if pen arc is handling finger rotation
    if (this.game.arcActive && this.game.arcFingerRotating) return;

    const rect = this.canvas.getBoundingClientRect();

    // Update touch positions
    for (const touch of Array.from(e.changedTouches)) {
      const state = this.activeTouches.get(touch.identifier);
      if (state) {
        state.currentX = touch.clientX - rect.left;
        state.currentY = touch.clientY - rect.top;
      }
    }

    // Process based on current gesture
    this.processGesture();
  }

  handleTouchEnd(e: TouchEvent) {
    e.preventDefault();

    // Skip if pen arc is handling finger rotation
    if (this.game.arcActive && this.game.arcFingerRotating) return;

    for (const touch of Array.from(e.changedTouches)) {
      this.activeTouches.delete(touch.identifier);
    }

    // Reset gesture if no more touches
    if (this.activeTouches.size === 0) {
      if (this.currentGesture === 'piece-drag' && this.game.isDraggingPiece()) {
        this.game.endDrag();
      }
      this.currentGesture = 'none';
      this.gestureStartTouches = [];
      if (this.isRotatingPieceTouch) {
        this.game.endTouchPieceRotation();
        this.isRotatingPieceTouch = false;
      }
    } else {
      // Re-detect gesture with remaining touches
      if (this.isRotatingPieceTouch && this.activeTouches.size < 2) {
        // Going from two-finger rotation back to one finger: resume dragging the piece
        const pieceIndex = this.game.endTouchPieceRotation();
        this.isRotatingPieceTouch = false;

        if (pieceIndex !== null && this.activeTouches.size === 1) {
          const remainingTouch = Array.from(this.activeTouches.values())[0];
          this.game.resumeDrag(pieceIndex, remainingTouch.currentX, remainingTouch.currentY);
          this.currentGesture = 'piece-drag';
          this.gestureStartTouches = [{ ...remainingTouch }];
          return;
        }
      }
      this.detectGesture();
    }
  }

  private detectGesture() {
    const touches = Array.from(this.activeTouches.values());
    const touchCount = touches.length;

    if (touchCount === 0) {
      this.currentGesture = 'none';
      return;
    }

    // Store starting positions for gesture
    this.gestureStartTouches = touches.map((t) => ({ ...t }));

    // Check if any touch is in tray
    const anyInTray = touches.some((t) => this.game.isInTray(t.currentY));
    const allInTray = touches.every((t) => this.game.isInTray(t.currentY));

    if (touchCount === 1) {
      if (anyInTray) {
        // If touching a piece in the tray, let PixiJS handle the drag
        const t = touches[0];
        if (this.game.hasPieceAtScreen(t.currentX, t.currentY)) {
          this.currentGesture = 'none';
        } else {
          this.currentGesture = 'tray-scroll';
        }
      } else {
        // Single finger on board - could be piece drag or board pan
        // This is handled by PixiJS events for pieces
        this.currentGesture = 'pan';
      }
    } else if (touchCount === 2) {
      if (allInTray) {
        this.currentGesture = 'tray-scroll';
      } else {
        // Two fingers - pinch/rotate
        this.currentGesture = 'pinch';
        this.initializePinch(touches);

        // Cancel any active PixiJS piece drag before starting pinch/rotation
        let draggedPieceIndex: number | null = null;
        if (this.game.isDraggingPiece()) {
          draggedPieceIndex = this.game.cancelDrag();
        }

        // If we were dragging a piece, rotate that piece regardless of where second finger is
        if (draggedPieceIndex !== null) {
          this.isRotatingPieceTouch = this.game.startTouchPieceRotationByIndex(draggedPieceIndex);
        } else {
          // Only rotate a piece if at least one finger is directly on a piece
          const finger0OnPiece = this.game.hasPieceAtScreen(touches[0].currentX, touches[0].currentY);
          const finger1OnPiece = this.game.hasPieceAtScreen(touches[1].currentX, touches[1].currentY);
          if (finger0OnPiece || finger1OnPiece) {
            const centerX = (touches[0].currentX + touches[1].currentX) / 2;
            const centerY = (touches[0].currentY + touches[1].currentY) / 2;
            this.isRotatingPieceTouch = this.game.startTouchPieceRotation(centerX, centerY);
          }
        }
        this.pieceZoomActive = false;
      }
    } else if (touchCount >= 3) {
      // Three fingers - pan/rotate board (overrides everything)
      this.currentGesture = 'rotate';
      this.initializePinch(touches.slice(0, 2)); // Use first two for rotation tracking
    }
  }

  private initializePinch(touches: TouchState[]) {
    if (touches.length < 2) return;

    const dx = touches[1].currentX - touches[0].currentX;
    const dy = touches[1].currentY - touches[0].currentY;

    this.initialPinchDistance = Math.sqrt(dx * dx + dy * dy);
    this.lastPinchDistance = this.initialPinchDistance;

    const bt = this.game.getBoardTransform();
    this.initialBoardScale = bt.scale;
    this.initialBoardX = bt.x;
    this.initialBoardY = bt.y;
    this.initialBoardRotation = bt.rotation;
    this.initialPinchCenter = {
      x: (touches[0].currentX + touches[1].currentX) / 2,
      y: (touches[0].currentY + touches[1].currentY) / 2,
    };

    this.initialPinchAngle = Math.atan2(dy, dx);
    this.lastPinchAngle = this.initialPinchAngle;
  }

  private processGesture() {
    const touches = Array.from(this.activeTouches.values());

    switch (this.currentGesture) {
      case 'tray-scroll':
        this.processTrayScroll(touches);
        break;
      case 'pan':
        this.processPan(touches);
        break;
      case 'piece-drag':
        this.processPieceDrag(touches);
        break;
      case 'pinch':
        this.processPinchZoom(touches);
        break;
      case 'rotate':
        this.processRotate(touches);
        break;
    }
  }

  private processTrayScroll(touches: TouchState[]) {
    if (touches.length === 0) return;

    // Calculate average horizontal movement
    let totalDx = 0;
    for (const touch of touches) {
      const start = this.gestureStartTouches.find((t) => t.id === touch.id);
      if (start) {
        totalDx += touch.currentX - start.currentX;
      }
    }

    const avgDx = totalDx / touches.length;

    // Update start positions for continuous scrolling
    for (const touch of touches) {
      const start = this.gestureStartTouches.find((t) => t.id === touch.id);
      if (start) {
        start.currentX = touch.currentX;
        start.currentY = touch.currentY;
      }
    }

    this.game.scrollTray(-avgDx);
  }

  private processPieceDrag(touches: TouchState[]) {
    if (touches.length === 0) return;

    const touch = touches[0];
    const start = this.gestureStartTouches.find((t) => t.id === touch.id);
    if (!start) return;

    const dx = touch.currentX - start.currentX;
    const dy = touch.currentY - start.currentY;

    start.currentX = touch.currentX;
    start.currentY = touch.currentY;

    this.game.movePiece(dx, dy);
  }

  private processPan(touches: TouchState[]) {
    if (touches.length === 0) return;
    // Don't pan board if a piece is being dragged (PixiJS handles piece drag)
    if (this.game.isDraggingPiece()) return;

    const touch = touches[0];
    const start = this.gestureStartTouches.find((t) => t.id === touch.id);
    if (!start) return;

    const dx = touch.currentX - start.currentX;
    const dy = touch.currentY - start.currentY;

    // Update start position for continuous panning
    start.currentX = touch.currentX;
    start.currentY = touch.currentY;

    // Only pan if not in tray
    if (!this.game.isInTray(touch.currentY)) {
      this.game.panBoard(dx, dy);
    }
  }

  private processPinchZoom(touches: TouchState[]) {
    if (touches.length < 2) return;

    const dx = touches[1].currentX - touches[0].currentX;
    const dy = touches[1].currentY - touches[0].currentY;

    const distance = Math.sqrt(dx * dx + dy * dy);
    const angle = Math.atan2(dy, dx);

    // Calculate center
    const centerX = (touches[0].currentX + touches[1].currentX) / 2;
    const centerY = (touches[0].currentY + touches[1].currentY) / 2;

    if (this.isRotatingPieceTouch) {
      // Rotate piece around finger centroid with two-finger twist
      const angleDelta = angle - this.lastPinchAngle;
      if (Math.abs(angleDelta) > 0.001) {
        this.game.rotatePieceAroundScreen(angleDelta, centerX, centerY);
      }

      // Move piece with average finger movement
      let totalDx = 0;
      let totalDy = 0;
      for (const touch of touches.slice(0, 2)) {
        const start = this.gestureStartTouches.find((t) => t.id === touch.id);
        if (start) {
          totalDx += touch.currentX - start.currentX;
          totalDy += touch.currentY - start.currentY;
          start.currentX = touch.currentX;
          start.currentY = touch.currentY;
        }
      }
      this.game.movePiece(totalDx / 2, totalDy / 2);

      // Zoom board even while rotating piece (with deadzone)
      if (this.lastPinchDistance > 0) {
        if (!this.pieceZoomActive) {
          const ratio = distance / this.initialPinchDistance;
          if (ratio < 0.5 || ratio > 1.5) {
            this.pieceZoomActive = true;
          }
        }
        if (this.pieceZoomActive) {
          const targetScale = this.initialBoardScale * (distance / this.initialPinchDistance);
          this.game.zoomBoardTo(centerX, centerY, targetScale);
        }
      }
    } else if (!this.game.isInTray(centerY)) {
      // Compute absolute board transform from initial + current finger positions
      // This ensures touch points track finger positions exactly
      const scaleRatio = this.initialPinchDistance > 0 ? distance / this.initialPinchDistance : 1;
      const angleDelta = angle - this.initialPinchAngle;
      const panDx = centerX - this.initialPinchCenter.x;
      const panDy = centerY - this.initialPinchCenter.y;

      const newScale = Math.max(0.25, Math.min(4, this.initialBoardScale * scaleRatio));
      const newRotation = this.initialBoardRotation + angleDelta;

      // The initial pinch center was anchored to a board-world point.
      // Compute where that board-world point ends up under the new transform,
      // then offset so it lands at the current pinch center.
      const sf = newScale / this.initialBoardScale;
      const cos = Math.cos(angleDelta);
      const sin = Math.sin(angleDelta);

      // Vector from initial board origin to initial pinch center
      const ox = this.initialPinchCenter.x - this.initialBoardX;
      const oy = this.initialPinchCenter.y - this.initialBoardY;

      // After scale+rotate around board origin, this vector becomes:
      const nx = (ox * cos - oy * sin) * sf;
      const ny = (ox * sin + oy * cos) * sf;

      // New board origin so that the initial pinch point maps to current pinch center
      const newX = centerX - nx;
      const newY = centerY - ny;

      this.game.setBoardTransform(newX, newY, newScale, newRotation);
    }

    this.lastPinchDistance = distance;
    this.lastPinchAngle = angle;
  }

  private processRotate(touches: TouchState[]) {
    // Three-finger gesture - rotate and pan board
    if (touches.length < 2) return;

    const dx = touches[1].currentX - touches[0].currentX;
    const dy = touches[1].currentY - touches[0].currentY;

    const angle = Math.atan2(dy, dx);
    const angleDelta = angle - this.lastPinchAngle;

    // Rotate board
    if (Math.abs(angleDelta) > 0.001) {
      this.game.rotateBoard(angleDelta);
    }

    // Also pan with average movement of all touches
    let totalDx = 0;
    let totalDy = 0;
    for (const touch of touches) {
      const start = this.gestureStartTouches.find((t) => t.id === touch.id);
      if (start) {
        totalDx += touch.currentX - start.currentX;
        totalDy += touch.currentY - start.currentY;
        start.currentX = touch.currentX;
        start.currentY = touch.currentY;
      }
    }

    const avgDx = totalDx / touches.length;
    const avgDy = totalDy / touches.length;

    this.game.panBoard(avgDx, avgDy);

    this.lastPinchAngle = angle;
  }
}
