import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG } from '../config.js';

const execFileAsync = promisify(execFile);

export async function probeVideo(filePath) {
  const args = [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ];

  const { stdout } = await execFileAsync(CONFIG.ffprobeBin, args, {
    maxBuffer: 10 * 1024 * 1024,
  });

  const data = JSON.parse(stdout);
  const videoStream = (data.streams || []).find((s) => s.codec_type === 'video');
  const audioStream = (data.streams || []).find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error(`Видеопоток не найден в файле: ${filePath}`);
  }

  // Handle rotation metadata (e.g. phone recordings)
  let width = Number(videoStream.width) || 0;
  let height = Number(videoStream.height) || 0;
  const sideRotation = (videoStream.side_data_list || []).find((d) => typeof d.rotation === 'number')?.rotation;
  const tagRotation = Number(videoStream.tags?.rotate || 0);
  const rotation = Math.abs(sideRotation || tagRotation);
  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }

  const duration =
    Number(data.format?.duration) ||
    Number(videoStream.duration) ||
    0;

  return {
    width,
    height,
    duration,
    hasAudio: Boolean(audioStream),
    codec: videoStream.codec_name || 'unknown',
    sizeBytes: Number(data.format?.size) || 0,
  };
}
