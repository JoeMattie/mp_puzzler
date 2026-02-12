// packages/server/src/routes/images.ts
import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAllImages, getImageById, createImage, deleteImage } from '../services/images.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = Router();

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const uploadsDir = path.join(__dirname, '../../uploads');
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB max
  },
  fileFilter: (_req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|gif|webp/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);

    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

router.get('/', async (_req, res) => {
  const images = await getAllImages();
  res.json(images);
});

router.get('/:id', async (req, res) => {
  const image = await getImageById(req.params.id);
  if (!image) {
    return res.status(404).json({ error: 'Image not found' });
  }
  res.json(image);
});

router.post('/', authMiddleware, upload.single('image'), async (req: AuthRequest, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const name = req.body.name || path.parse(req.file.originalname).name;

    // Get image dimensions using sharp
    const metadata = await sharp(req.file.path).metadata();

    if (!metadata.width || !metadata.height) {
      return res.status(400).json({ error: 'Could not determine image dimensions' });
    }

    const image = await createImage({
      url: `/uploads/${req.file.filename}`,
      width: metadata.width,
      height: metadata.height,
      name,
      uploadedBy: req.session!.id,
    });

    res.json(image);
  } catch (err: any) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'Failed to upload image' });
  }
});

router.delete('/:id', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await deleteImage(req.params.id, req.session!.id);
    res.json(result);
  } catch (err: any) {
    console.error('Delete error:', err);
    res.status(400).json({ error: err.message || 'Failed to delete image' });
  }
});

export const imagesRouter: Router = router;
