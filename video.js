import axios from "axios";
import ffmpeg from "fluent-ffmpeg";
import { partAudioAndText, getSurahDataRange } from "./utility/data.js";
import { getBackgroundPath } from "./utility/background.js";
import { deleteVidData, deleteOldVideosAndTempFiles } from "./utility/delete.js";
import { generateSubtitles } from "./utility/subtitle.js";
import { uploadToStorage, downloadFromStorage } from "./utility/storage.js";
import { runAutoSync } from "./utility/autoSync.js";
import { VIDEO_DEFAULTS, ALLOWED_FONT_CHARS, PATHS } from "./utility/config.js";
import { validateSafeUrl } from "./utility/validation.js";
import fs from "fs";
import * as mm from "music-metadata";
import path from "path";
import os from 'os';

const api = axios.create({
  timeout: VIDEO_DEFAULTS.API_TIMEOUT,
});

let cachedEncoder = null;

async function detectBestEncoder() {
  if (cachedEncoder) return cachedEncoder;

  return new Promise((resolve) => {
    ffmpeg.getAvailableCodecs((err, codecs) => {
      if (err) {
        console.warn("Failed to query FFmpeg codecs, defaulting to libx264");
        cachedEncoder = 'libx264';
        return resolve('libx264');
      }

      const platform = os.platform();
      if (codecs['h264_nvenc']) {
        cachedEncoder = 'h264_nvenc'; // NVIDIA GPU
      } else if (platform === 'darwin' && codecs['h264_videotoolbox']) {
        cachedEncoder = 'h264_videotoolbox'; // macOS Apple Silicon/Intel
      } else if (codecs['h264_amf']) {
        cachedEncoder = 'h264_amf'; // AMD GPU
      } else if (codecs['h264_qsv']) {
        cachedEncoder = 'h264_qsv'; // Intel QuickSync
      } else if (codecs['h264_vaapi']) {
        cachedEncoder = 'h264_vaapi'; // Linux Generic HW
      } else {
        cachedEncoder = 'libx264'; // CPU Fallback
      }

      console.log(`[FFmpeg] Optimal Encoder Detected: ${cachedEncoder}`);
      resolve(cachedEncoder);
    });
  });
}
function getEncoderSettings(encoder) {
  const common = ['-pix_fmt yuv420p', '-movflags +faststart'];

  switch (encoder) {
    case 'h264_nvenc':
      // p4 = medium preset, rc=vbr_hq for better quality control
      return [...common, '-preset p4', '-rc vbr_hq', '-cq 23', '-b:v 0'];

    case 'h264_videotoolbox':
      // q:v is quality (0-100 on modern ffmpeg, roughly)
      return [...common, '-q:v 60', '-allow_sw 1'];

    case 'h264_amf':
      return [...common, '-usage transcoding', '-rc cqp', '-qp_i 23', '-qp_p 23'];

    case 'h264_qsv':
      return [...common, '-global_quality 23', '-look_ahead 1'];

    case 'libx264':
    default:
      return [...common, '-preset ultrafast', '-crf 28', '-tune fastdecode', '-threads auto'];
  }
}

async function getMetadataInfo(surahNumber, editionIdentifier) {
  try {
    const surahRes = await axios.get(`https://api.alquran.cloud/v1/surah/${surahNumber}`);
    const surahName = surahRes.data.data.name;

    let reciterName = "";
    let rewayat = "";

    if (editionIdentifier) {
      if (editionIdentifier.startsWith('http')) {
        try {
          const metadataPath = path.resolve("Data/metadata.json");
          if (fs.existsSync(metadataPath)) {
            const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
            const targetUrl = editionIdentifier.replace(/\/$/, "");

            for (const reciter of metadata.reciters) {
              for (const moshaf of reciter.moshafs) {
                const moshafUrl = moshaf.server.replace(/\/$/, "");
                if (moshafUrl === targetUrl) {
                  reciterName = reciter.name;
                  rewayat = moshaf.name;
                  break;
                }
              }
              if (reciterName) break;
            }
          }

          if (!reciterName) {
            const parsedUrl = new URL(editionIdentifier);
            const parts = parsedUrl.pathname.split("/").filter(Boolean);
            reciterName = parts[0] || "";
            rewayat = parts[1] || "";
          }
        } catch (err) {
          console.error("Error looking up Arabic names:", err);
        }
      } else {
        try {
          const editionRes = await axios.get(`https://api.alquran.cloud/v1/edition`);
          const edition = editionRes.data.data.find(e => e.identifier === editionIdentifier);
          if (edition) {
            reciterName = edition.name;
            rewayat = edition.englishName;
          }
        } catch (e) { }
      }
    }

    return { surahName, reciterName, rewayat };

  } catch (error) {
    console.error("Error fetching metadata info:", error.message);
    return { surahName: `Surah ${surahNumber}`, reciterName: "", rewayat: "" };
  }
}

function sanitizeFontName(fontName) {
  const name = fontName || VIDEO_DEFAULTS.DEFAULT_FONT;
  if (!ALLOWED_FONT_CHARS.test(name)) {
    console.warn(`Unsafe font name rejected: "${name}", using default.`);
    return VIDEO_DEFAULTS.DEFAULT_FONT;
  }
  return name;
}

export async function runFFmpegRender({
  backgroundPath,
  audioPath,
  outputPath,
  subtitleFilter,
  audioLen,
  startTimeOffset,
  progressCallback,
  watermarkText = VIDEO_DEFAULTS.WATERMARK_TEXT,
  watermarkEnabled = VIDEO_DEFAULTS.WATERMARK_ENABLED,
  ffmpegTimeoutMs = 300000,
}) {
  const encoder = await detectBestEncoder();
  const encoderOptions = getEncoderSettings(encoder);
  const fontPath = path.relative(process.cwd(), path.join(PATHS.FONT, 'TaseesRegular.ttf')).replace(/\\/g, '/');
  const safeWatermark = watermarkText.replace(/:/g, '：').replace(/'/g, "\u2019");
  const watermarkFilter = `drawtext=text='${safeWatermark}':x=main_w-text_w-40:y=main_h-text_h-40:fontfile='${fontPath}':fontsize=22:fontcolor=white@0.8:shadowcolor=black@0.6:shadowx=2:shadowy=2`;
  const finalFilter = watermarkEnabled ? `${subtitleFilter},${watermarkFilter}` : subtitleFilter;

  const buildCommand = (enc, encOpts) => {
    const command = ffmpeg()
      .input(backgroundPath)
      .inputOptions(['-stream_loop -1']);

    const audioInput = command.input(audioPath);
    if (startTimeOffset > 0) {
      audioInput.seekInput(startTimeOffset);
    }

    command
      .audioCodec("aac")
      .videoCodec(enc)
      .outputOptions(['-map', '0:v:0', '-map', '1:a:0'])
      .outputOptions(encOpts)
      .outputOptions(['-ar 44100', '-ac 2', '-b:a 128k'])
      .videoFilter(finalFilter)
      .output(outputPath);

    if (audioLen) command.duration(audioLen);

    return command;
  };

  return new Promise((resolve, reject) => {
    let activeCommand = null;
    let timer = null;
    
    const clearWatchdog = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const startWatchdog = (cmd) => {
      clearWatchdog();
      activeCommand = cmd;
      timer = setTimeout(() => {
        console.error(`[Watchdog] FFmpeg render process timed out after ${ffmpegTimeoutMs}ms. Killing command.`);
        if (activeCommand && typeof activeCommand.kill === 'function') {
          try {
            activeCommand.kill('SIGKILL');
          } catch (e) {
            console.error('[Watchdog] Failed to kill FFmpeg process:', e.message);
          }
        }
        reject(new Error(`FFmpeg render process timed out after ${ffmpegTimeoutMs}ms`));
      }, ffmpegTimeoutMs);
    };

    const command = buildCommand(encoder, encoderOptions);
    startWatchdog(command);

    command
      .on('progress', (progress) => {
        startWatchdog(command);
        const mappedProgress = 60 + (progress.percent * 0.3);
        progressCallback({
          step: `Rendering: ${Math.round(progress.percent || 0)}%`,
          percent: Math.min(90, mappedProgress),
        });
      })
      .on("end", () => {
        clearWatchdog();
        resolve();
      })
      .on("error", (err, stdout, stderr) => {
        clearWatchdog();
        console.error("FFmpeg error:", stderr);

        if (encoder !== 'libx264') {
          console.warn("Hardware encoding failed, retrying with CPU...");
          cachedEncoder = 'libx264';
          const cpuOptions = getEncoderSettings('libx264');
          const cpuCommand = buildCommand('libx264', cpuOptions);
          startWatchdog(cpuCommand);

          cpuCommand
            .on('progress', (progress) => {
              startWatchdog(cpuCommand);
              const mappedProgress = 60 + (progress.percent * 0.3);
              progressCallback({
                step: `Rendering: ${Math.round(progress.percent || 0)}%`,
                percent: Math.min(90, mappedProgress),
              });
            })
            .on('end', () => {
              clearWatchdog();
              resolve();
            })
            .on('error', (e) => {
              clearWatchdog();
              reject(new Error(e));
            });
          cpuCommand.run();
        } else {
          reject(new Error(stderr));
        }
      })
      .run();
  });
}

async function waitForAudioFile(audioPath) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const check = setInterval(() => {
      if (++attempts > VIDEO_DEFAULTS.AUDIO_CHECK_MAX_ATTEMPTS) {
        clearInterval(check);
        return reject(new Error(`Audio file access timed out: ${audioPath}`));
      }
      if (fs.existsSync(audioPath) && fs.statSync(audioPath).size > 0) {
        clearInterval(check);
        resolve();
      }
    }, VIDEO_DEFAULTS.AUDIO_CHECK_INTERVAL_MS);
  });
}

async function getAudioDuration(audioPath) {
  try {
    const metadata = await mm.parseFile(audioPath);
    return metadata.format.duration;
  } catch (error) {
    console.error("Error reading audio file:", error);
    return 0;
  }
}

export async function generateFullVideo(
  surahNumber, removeFiles, color, useCustomBackground, videoNumber, edition, size, crop, customAudioPath, fontName, translationEdition, transliterationEdition,
  progressCallback = () => { },
  userVerseTimings = null,
  subtitlePosition = 'bottom',
  showMetadata = false,
  audioSource = 'api',
  autoSync = false,
  userId = null,
  selectedImageUrls = null,
  resolution = '720p',
  ffmpegTimeoutMs = 300000
) {
  const endVerse = await getEndVerse(surahNumber);
  if (endVerse === -1) {
    throw new Error(`Could not retrieve data for Surah ${surahNumber}. The API might be down or the Surah number is invalid.`);
  }
  progressCallback({ step: 'Starting full video generation', percent: 0 });
  return generatePartialVideo(
    surahNumber, 1, endVerse, removeFiles, color, useCustomBackground, videoNumber, edition, size, crop, customAudioPath, fontName, translationEdition, transliterationEdition, progressCallback, userVerseTimings, subtitlePosition, showMetadata, audioSource, autoSync, userId, selectedImageUrls, resolution, ffmpegTimeoutMs
  );
}

export async function generatePartialVideo(
  surahNumber, startVerse, endVerse, removeFiles, color, useCustomBackground, videoNumber, edition, size, crop, customAudioPath, fontName, translationEdition, transliterationEdition,
  progressCallback = () => { },
  userVerseTimings = null,
  subtitlePosition = 'bottom',
  showMetadata = false,
  audioSource = 'api',
  autoSync = false,
  userId = null,
  selectedImageUrls = null,
  resolution = '720p',
  ffmpegTimeoutMs = 300000
) {
  console.log("MAKING A VIDEO");
  console.log("DEBUG ARGS:", { surahNumber, startVerse, edition, customAudioPath });
  progressCallback({ step: 'Starting video generation', percent: 0 });

  const runId = `run_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const jobTempDir = path.resolve(`Data/temp/${runId}`);
  if (!fs.existsSync(jobTempDir))
    fs.mkdirSync(jobTempDir, { recursive: true });

  const limit = await getEndVerse(surahNumber);
  if (limit === -1) {
    throw new Error(`Could not get Surah data for S${surahNumber}.`);
  }

  if (!surahNumber || !startVerse || !endVerse) throw new Error("Missing required parameters.");
  if (endVerse > limit) endVerse = limit;
  color = color || VIDEO_DEFAULTS.DEFAULT_COLOR;
  crop = crop || VIDEO_DEFAULTS.DEFAULT_CROP;
  fontName = sanitizeFontName(fontName);
  let audioPath, textPath, durationsFile;

  if (audioSource === 'custom') {
    if (!customAudioPath || typeof customAudioPath !== 'string') {
      throw new Error('Invalid custom audio path.');
    }
    if (customAudioPath.startsWith('uploads/')) {
      if (customAudioPath.includes('..')) {
        throw new Error('Path traversal detected: Invalid cloud audio key.');
      }
      progressCallback({ step: 'Downloading Audio from Cloud', percent: 5 });
      const localTempAudio = path.join(jobTempDir, path.basename(customAudioPath));
      await downloadFromStorage(customAudioPath, localTempAudio);
      audioPath = localTempAudio;
      customAudioPath = localTempAudio;
    } else {
      const resolvedAudio = path.resolve(customAudioPath);
      const allowedAudioRoots = [
        path.resolve('Data/audio'),
        path.resolve('Data/temp'),
        path.resolve(jobTempDir)
      ];
      const isAllowedAudio = allowedAudioRoots.some(
        root => resolvedAudio.startsWith(root + path.sep) || resolvedAudio === root
      );
      if (!isAllowedAudio) {
        throw new Error('Path traversal detected: Access to local audio file is forbidden');
      }
      if (!fs.existsSync(resolvedAudio)) throw new Error(`Audio missing: ${customAudioPath}`);
      audioPath = resolvedAudio;
      customAudioPath = resolvedAudio;
    }

    progressCallback({ step: 'Fetching text data', percent: 10 });
    const result = await fetchTextOnly(surahNumber, startVerse, endVerse, translationEdition, transliterationEdition, jobTempDir);
    textPath = result.textPath;
    durationsFile = result.durationsFile;

    if (autoSync) {
      progressCallback({ step: 'Auto-Syncing (Groq)...', percent: 15 });
      try {
        console.log("Running Auto-Syncing on:", audioPath);
        const aiTimings = await runAutoSync(audioPath, surahNumber, startVerse, endVerse, limit);
        userVerseTimings = aiTimings;
        console.log("AI Timings Applied:", userVerseTimings.length, "segments");
        if (!userVerseTimings || userVerseTimings.length === 0) {
          throw new Error("AI returned 0 segments. Check audio clarity.");
        }
      } catch (err) {
        console.error("AI Sync Failed:", err);
        throw new Error(`AI Synchronization failed: ${err.message}`);
      }
    }
  } else {
    progressCallback({ step: 'Fetching audio and text', percent: 10 });
    const result = await fetchAudioAndText(surahNumber, startVerse, endVerse, edition, translationEdition, transliterationEdition, jobTempDir);
    audioPath = result.audioPath;
    textPath = result.textPath;
    durationsFile = result.durationsFile;
    if (result.aiTimings) {
      userVerseTimings = result.aiTimings;
    }
  }

  if ((!userVerseTimings || userVerseTimings.length === 0) && audioSource !== 'custom') {
    throw new Error("Auto-Sync failed to find matching verses. Aborting to prevent full-length video rendering.");
  }

  await waitForAudioFile(audioPath);

  progressCallback({ step: 'Processing audio', percent: 30 });
  let audioLen = await getAudioDuration(audioPath);

  let startTimeOffset = 0;
  let shiftedTimings = null;

  if (userVerseTimings && userVerseTimings.length > 0) {
    const firstVerse = userVerseTimings[0];
    const lastVerse = userVerseTimings[userVerseTimings.length - 1];

    startTimeOffset = firstVerse.start - 0.2;
    const endTimeOffset = lastVerse.end;

    audioLen = (endTimeOffset - startTimeOffset) + 0.5;
    console.log(`[Trim] Seeking to ${startTimeOffset.toFixed(2)}s, New Duration: ${audioLen.toFixed(2)}s`);

    shiftedTimings = userVerseTimings.map(v => ({
      verse_num: v.verse_num,
      start: v.start - startTimeOffset,
      end: v.end - startTimeOffset
    }));
  } else {
    audioLen = Math.ceil(audioLen || 0) + 1;
  }

  progressCallback({ step: 'Preparing background video', percent: 40 });
  const verseInfo = { surahNumber, startVerse, endVerse, translationEdition };
  const backgroundPath = await getBackgroundPath(useCustomBackground, videoNumber || 1, audioLen, crop, verseInfo, selectedImageUrls, resolution, jobTempDir);

  progressCallback({ step: 'Generating subtitles', percent: 50 });
  const subPath = path.join(jobTempDir, `Surah_${surahNumber}_Subtitles_from_${startVerse}_to_${endVerse}.ass`);
  const aColor = cssColorToASS(color);
  let metadata = null;
  if (showMetadata) {
    metadata = await getMetadataInfo(surahNumber, edition);
  }

  await generateSubtitles(
    surahNumber, startVerse, endVerse, aColor, VIDEO_DEFAULTS.FONT_POSITION, fontName, size,
    audioLen, customAudioPath || audioPath, shiftedTimings || userVerseTimings,
    subtitlePosition, metadata, 0, jobTempDir
  );

  const outputDir = path.resolve("Output_Video");
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  const outputFileName = `Surah_${surahNumber}_Video_from_${startVerse}_to_${endVerse}_${Date.now()}.mp4`;
  const outputPath = path.join(outputDir, outputFileName);

  const escapedSubPath = subPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\''");
  const subtitleFilter = `subtitles='${escapedSubPath}':force_style='Fontname=${fontName},Encoding=1'`;

  progressCallback({ step: 'Rendering final video', percent: 60 });
  await runFFmpegRender({
    backgroundPath,
    audioPath,
    outputPath,
    subtitleFilter,
    audioLen,
    startTimeOffset,
    progressCallback,
    ffmpegTimeoutMs
  });

  progressCallback({ step: 'Uploading to Cloud', percent: 95 });
  try {
    const s3Key = userId ? `videos/${userId}/${outputFileName}` : `videos/${outputFileName}`;
    await uploadToStorage(outputPath, s3Key, 'video/mp4');

    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }

    await new Promise(r => setTimeout(r, VIDEO_DEFAULTS.CLEANUP_DELAY_MS));

    try {
      await deleteVidData(removeFiles, audioPath, textPath, backgroundPath, durationsFile, subPath, customAudioPath);
    } catch (e) { console.warn('Cleanup warning:', e.message); }

    if (removeFiles && fs.existsSync(jobTempDir)) {
      try {
        fs.rmSync(jobTempDir, { recursive: true, force: true });
        console.log(`Deleted job temp directory: ${jobTempDir}`);
      } catch (e) {
        console.warn('Job temp directory cleanup warning:', e.message);
      }
    }

    deleteOldVideosAndTempFiles();

    progressCallback({ step: 'Complete', percent: 100 });

    return { vidPath: s3Key, isRemote: true };

  } catch (error) {
    console.error("Cloud upload failed:", error);
    throw new Error("Video generated but failed to upload to cloud.");
  }
}

async function fetchAudioAndText(surahNumber, startVerse, endVerse, edition, translationEdition, transliterationEdition, jobTempDir) {
  const isMp3Quran = edition && edition.startsWith('http');
  const pad3 = (n) => String(n).padStart(3, '0');
  let audioPath;
  let aiTimings = null;
  console.log(`[FetchAudio] Starting... Edition: ${edition}, MP3Quran: ${isMp3Quran}`);
  const textResult = await fetchTextOnly(surahNumber, startVerse, endVerse, translationEdition, transliterationEdition, jobTempDir);

  if (isMp3Quran) {
    console.log(`[Audio] Detected MP3Quran URL: ${edition}`);
    const fileName = `${pad3(surahNumber)}.mp3`;
    const baseUrl = edition.endsWith('/') ? edition : `${edition}/`;
    const fullUrl = `${baseUrl}${fileName}`;
    const ssrfError = await validateSafeUrl(fullUrl);
    if (ssrfError) {
      throw new Error(`Unsafe audio URL rejected: ${ssrfError}`);
    }
    const tempFullAudio = path.join(jobTempDir, `${Date.now()}_${fileName}`);
    console.log(`[Audio] Downloading from: ${fullUrl}`);

    try {
      await downloadFile(fullUrl, tempFullAudio);
      console.log(`[Audio] Downloaded to: ${tempFullAudio}`);
      audioPath = tempFullAudio;
      console.log("[Audio] Starting Auto-Sync...");
      const totalVerses = await getEndVerse(surahNumber);
      aiTimings = await runAutoSync(tempFullAudio, surahNumber, startVerse, endVerse, totalVerses);
      console.log("[Audio] Auto-Sync successful");
    } catch (e) {
      console.error("[Audio] Error during MP3Quran processing:", e);
      if (fs.existsSync(tempFullAudio)) {
        audioPath = tempFullAudio;
      } else {
        throw new Error(`Failed to download audio from ${fullUrl}: ${e.message}`);
      }
    }

  } else {
    const res = await partAudioAndText(surahNumber, startVerse, endVerse, edition, "quran-simple", translationEdition, transliterationEdition, jobTempDir, jobTempDir);
    if (res === -1) throw new Error("API Fetch failed for Al-Quran Cloud");
    audioPath = path.join(jobTempDir, `Surah_${surahNumber}_Audio_from_${startVerse}_to_${endVerse}.mp3`);
  }

  if (!audioPath) {
    throw new Error("fetchAudioAndText failed to determine an audio path.");
  }
  return {
    audioPath,
    textPath: textResult.textPath,
    durationsFile: textResult.durationsFile,
    aiTimings
  };
}

async function fetchTextOnly(surahNumber, startVerse, endVerse, translationEdition, transliterationEdition, jobTempDir) {
  const textPath = path.join(jobTempDir, `Surah_${surahNumber}_Text_from_${startVerse}_to_${endVerse}.txt`);
  const durationsFile = path.join(jobTempDir, `Surah_${surahNumber}_Durations_from_${startVerse}_to_${endVerse}.json`);
  const transId = (!translationEdition || translationEdition === "null") ? null : translationEdition;
  const { combinedText, combinedTranslation, combinedTransliteration, durationPerAyah } = await getSurahDataRange(surahNumber, startVerse, endVerse, null, "quran-simple", transId, transliterationEdition, true);

  if (combinedText) {
    const textOutputDir = jobTempDir;
    if (!fs.existsSync(textOutputDir)) fs.mkdirSync(textOutputDir, { recursive: true });

    fs.writeFileSync(textPath, combinedText, "utf-8");

    const translationOutputFile = path.join(textOutputDir, `Surah_${surahNumber}_Translation_from_${startVerse}_to_${endVerse}.txt`);
    if (combinedTranslation) {
      fs.writeFileSync(translationOutputFile, combinedTranslation, "utf-8");
    } else if (fs.existsSync(translationOutputFile)) {
      fs.unlinkSync(translationOutputFile);
    }

    const transliterationOutputFile = path.join(textOutputDir, `Surah_${surahNumber}_Transliteration_from_${startVerse}_to_${endVerse}.txt`);
    if (combinedTransliteration) {
      fs.writeFileSync(transliterationOutputFile, combinedTransliteration, "utf-8");
    } else if (fs.existsSync(transliterationOutputFile)) {
      fs.unlinkSync(transliterationOutputFile);
    }

    fs.writeFileSync(durationsFile, JSON.stringify(durationPerAyah), "utf-8");
  }
  return { textPath, durationsFile };
}

async function getEndVerse(surahNumber, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await api.get(`https://api.alquran.cloud/v1/surah/${surahNumber}`);
      if (response.data?.data?.numberOfAyahs) {
        return response.data.data.numberOfAyahs;
      }
    } catch (error) {
      console.error(`Error fetching end verse (Attempt ${i + 1}/${retries}): ${error.message}`);
      if (i === retries - 1) return -1;
      await new Promise(res => setTimeout(res, 1000));
    }
  }
  return -1;
}

async function downloadFile(url, dest) {
  const writer = fs.createWriteStream(dest);
  const response = await axios({
    url,
    method: 'GET',
    responseType: 'stream',
    timeout: 300000, // 5 minute timeout for large files
  });
  const totalLength = parseInt(response.headers['content-length'] || '0');
  let downloaded = 0;
  let lastLoggedMB = 0;
  response.data.on('data', (chunk) => {
    downloaded += chunk.length;
    const currentMB = Math.floor(downloaded / (1024 * 1024));
    if (currentMB > lastLoggedMB) {
      lastLoggedMB = currentMB;
      if (totalLength > 0) {
        const pct = ((downloaded / totalLength) * 100).toFixed(1);
        console.log(`[Download] ${pct}% (${currentMB}MB / ${(totalLength / 1024 / 1024).toFixed(1)}MB)`);
      } else {
        console.log(`[Download] ${currentMB}MB downloaded...`);
      }
    }
  });
  response.data.pipe(writer);
  return new Promise((resolve, reject) => {
    writer.on('finish', () => {
      console.log(`[Download] Complete: ${(downloaded / 1024 / 1024).toFixed(1)}MB`);
      resolve();
    });
    writer.on('error', reject);
  });
}

const cssColorToASS = (cssColor) => {
  if (!cssColor) return '&H00FFFFFF';
  const hex = cssColor.replace("#", "");
  const r = hex.slice(0, 2);
  const g = hex.slice(2, 4);
  const b = hex.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
};