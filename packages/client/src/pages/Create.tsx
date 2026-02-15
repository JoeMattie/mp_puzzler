// packages/client/src/pages/Create.tsx
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../stores/auth';

const PIECE_COUNTS = [6, 25, 200, 300, 400, 500, 600, 700, 800, 900];

type ImageItem = {
  id: string;
  url: string;
  name: string;
  isCurated: boolean;
  uploadedBy: string | null;
};

export function Create() {
  const navigate = useNavigate();
  const sessionId = useAuth((state) => state.sessionId);
  const [images, setImages] = useState<ImageItem[]>([]);
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [pieceCount, setPieceCount] = useState(6);
  const [tileType, setTileType] = useState('classic');
  const [isCreating, setIsCreating] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadImages();
  }, []);

  async function loadImages() {
    try {
      const data = await api.images.list();
      setImages(data);
    } catch (err) {
      console.error('Failed to load images:', err);
    }
  }

  async function handleCreate() {
    if (!selectedImage) {
      setError('Please select an image');
      return;
    }

    setIsCreating(true);
    setError(null);

    try {
      const game = await api.games.create({
        imageId: selectedImage,
        pieceCount,
        tileType,
      });
      navigate(`/play/${game.urlSlug}`);
    } catch (err: any) {
      setError(err.message);
      setIsCreating(false);
    }
  }

  async function handleUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;

    setIsUploading(true);
    setError(null);

    try {
      const uploadedImage = await api.images.upload(file);
      await loadImages();
      setSelectedImage(uploadedImage.id);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }

  async function handleDelete(imageId: string) {
    if (!confirm('Are you sure you want to delete this image?')) {
      return;
    }

    try {
      await api.images.delete(imageId);
      await loadImages();
      if (selectedImage === imageId) {
        setSelectedImage(null);
      }
    } catch (err: any) {
      setError(err.message);
    }
  }

  function canDeleteImage(image: ImageItem): boolean {
    return !image.isCurated && image.uploadedBy === sessionId;
  }

  return (
    <div style={{ padding: '40px', maxWidth: 800, margin: '0 auto' }}>
      <h1>Create New Puzzle</h1>

      <section style={{ marginTop: 30 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h2 style={{ margin: 0 }}>1. Select an Image</h2>
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleUpload}
              style={{ display: 'none' }}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="btn-secondary"
            >
              {isUploading ? 'Uploading...' : '+ Upload Image'}
            </button>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 16, marginTop: 16 }}>
          {images.map((img) => (
            <div
              key={img.id}
              style={{
                position: 'relative',
                cursor: 'pointer',
                border: selectedImage === img.id ? '3px solid #667eea' : '3px solid transparent',
                borderRadius: 8,
                overflow: 'hidden',
              }}
            >
              <div onClick={() => setSelectedImage(img.id)}>
                <img src={img.url} alt={img.name} style={{ width: '100%', aspectRatio: '4/3', objectFit: 'cover' }} />
                <div style={{ padding: 8, background: '#222', textAlign: 'center' }}>
                  {img.name}
                  {img.isCurated && <span style={{ fontSize: 10, marginLeft: 4, opacity: 0.7 }}>(curated)</span>}
                </div>
              </div>
              {canDeleteImage(img) && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDelete(img.id);
                  }}
                  style={{
                    position: 'absolute',
                    top: 8,
                    right: 8,
                    background: '#ff5252',
                    border: 'none',
                    color: 'white',
                    borderRadius: 4,
                    padding: '4px 8px',
                    cursor: 'pointer',
                    fontSize: 12,
                  }}
                >
                  Delete
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      <section style={{ marginTop: 30 }}>
        <h2>2. Number of Pieces</h2>
        <div style={{ display: 'flex', gap: 12, marginTop: 16, flexWrap: 'wrap' }}>
          {PIECE_COUNTS.map((count) => (
            <button
              key={count}
              onClick={() => setPieceCount(count)}
              className={pieceCount === count ? 'btn-primary' : 'btn-secondary'}
            >
              {count}
            </button>
          ))}
        </div>
      </section>

      <section style={{ marginTop: 30 }}>
        <h2>3. Tile Style</h2>
        <div style={{ display: 'flex', gap: 12, marginTop: 16 }}>
          <button
            onClick={() => setTileType('classic')}
            className={tileType === 'classic' ? 'btn-primary' : 'btn-secondary'}
          >
            Classic
          </button>
          <button disabled style={{ opacity: 0.5 }} className="btn-secondary">
            Pentagon (Coming Soon)
          </button>
        </div>
      </section>

      {error && (
        <div style={{ marginTop: 20, padding: 16, background: '#ff5252', borderRadius: 8 }}>
          {error}
        </div>
      )}

      <div style={{ marginTop: 40 }}>
        <button
          onClick={handleCreate}
          disabled={isCreating || !selectedImage}
          className="btn-primary"
          style={{ width: '100%', padding: 16, fontSize: 18 }}
        >
          {isCreating ? 'Creating...' : 'Create Puzzle'}
        </button>
      </div>
    </div>
  );
}
