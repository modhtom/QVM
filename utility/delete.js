import fs from "fs";
import { readdir, stat } from "fs";
import path, { join } from "path";

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 200;

function isSafeDeleteTarget(filePath) {
  const resolved = path.resolve(filePath);
  const allowedRoots = [path.resolve("Data"), path.resolve("Output_Video")];
  return allowedRoots.some(root => resolved.startsWith(root + path.sep));
}

async function safeUnlink(filePath) {
  if (!isSafeDeleteTarget(filePath)) {
    console.warn(`Blocked deletion outside allowed directories: ${filePath}`);
    return;
  }
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      await fs.promises.unlink(filePath);
      console.log(`Deleted: ${filePath}`);
      return;
    } catch (err) {
      if (err.code === 'ENOENT') return; // File already deleted
      if (attempt < RETRY_ATTEMPTS) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
      } else {
        console.warn(`Failed to delete ${filePath} after ${RETRY_ATTEMPTS} attempts:`, err.message);
      }
    }
  }
}

export async function deleteVidData(
  removeFiles,
  audioPath,
  textPath,
  backgroundPath,
  durationsFile,
  subFile,
  customAudioPath
) {
  if (!removeFiles) return;

  const filesToDelete = [
    audioPath,
    textPath,
    backgroundPath,
    durationsFile,
    subFile,
    customAudioPath,
  ].filter(Boolean);

  await Promise.allSettled(
    filesToDelete.map(f => safeUnlink(f))
  );
}

export function deleteOldVideosAndTempFiles() {
  const videoFolder = "Output_Video/";
  const tempFolder = "Data/temp/";
  const videoThresholdMs = 24 * 60 * 60 * 1000; // 24 hours
  const tempThresholdMs = 2 * 60 * 60 * 1000; // 2 hours
  const currentTime = Date.now();

  cleanDirectory(tempFolder, currentTime, tempThresholdMs);
  cleanDirectory(videoFolder, currentTime, videoThresholdMs);
}

function cleanDirectory(dirPath, currentTime, thresholdMs) {
  readdir(dirPath, (err, files) => {
    if (err) return console.log("Error reading directory", err);
    files.forEach((file) => {
      const filePath = join(dirPath, file);
      stat(filePath, (err, stats) => {
        if (err) return console.log("Error getting file stats", err);
        const age = currentTime - stats.ctimeMs;
        if (age > thresholdMs) {
          fs.rm(filePath, { recursive: true, force: true }, (err) => {
            if (err) console.log("Error deleting file/directory", err);
            else console.log(`Deleted: ${filePath}`);
          });
        }
      });
    });
  });
}