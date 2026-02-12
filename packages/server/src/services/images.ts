// packages/server/src/services/images.ts
import { prisma } from '../lib/prisma.js';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function getCuratedImages() {
  return prisma.image.findMany({
    where: { isCurated: true },
    select: {
      id: true,
      url: true,
      width: true,
      height: true,
      name: true,
    },
  });
}

export async function getAllImages() {
  return prisma.image.findMany({
    select: {
      id: true,
      url: true,
      width: true,
      height: true,
      name: true,
      isCurated: true,
      uploadedBy: true,
    },
    orderBy: [
      { isCurated: 'desc' },
      { createdAt: 'desc' },
    ],
  });
}

export async function getImageById(id: string) {
  return prisma.image.findUnique({
    where: { id },
    select: {
      id: true,
      url: true,
      width: true,
      height: true,
      name: true,
      isCurated: true,
      uploadedBy: true,
    },
  });
}

export async function createImage(data: {
  url: string;
  width: number;
  height: number;
  name: string;
  uploadedBy: string;
}) {
  return prisma.image.create({
    data: {
      ...data,
      isCurated: false,
    },
    select: {
      id: true,
      url: true,
      width: true,
      height: true,
      name: true,
      isCurated: true,
      uploadedBy: true,
    },
  });
}

export async function deleteImage(id: string, sessionId: string) {
  const image = await prisma.image.findUnique({
    where: { id },
    select: {
      id: true,
      url: true,
      isCurated: true,
      uploadedBy: true,
      puzzles: {
        select: { id: true },
      },
    },
  });

  if (!image) {
    throw new Error('Image not found');
  }

  if (image.isCurated) {
    throw new Error('Cannot delete curated images');
  }

  if (image.uploadedBy !== sessionId) {
    throw new Error('You can only delete images you uploaded');
  }

  if (image.puzzles.length > 0) {
    throw new Error('Cannot delete image that is used in puzzles');
  }

  // Delete the file from filesystem if it's a user upload
  if (image.url.startsWith('/uploads/')) {
    const uploadsDir = path.join(__dirname, '../../uploads');
    const filename = path.basename(image.url);
    const filepath = path.join(uploadsDir, filename);

    try {
      await fs.unlink(filepath);
    } catch (err) {
      console.error('Failed to delete file:', err);
      // Continue with database deletion even if file deletion fails
    }
  }

  await prisma.image.delete({
    where: { id },
  });

  return { success: true };
}
