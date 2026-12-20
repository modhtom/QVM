import express from "express";
import axios from "axios";
import fs from "fs";
import path from "path";
import { EventEmitter } from 'events';
import { fileURLToPath } from "url";
import cors from "cors";
import multer from "multer";
import rateLimit from 'express-rate-limit';
import helmet from "helmet";
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { uploadToStorage, deleteFromStorage } from "./utility/storage.js";
import { getSurahDataRange } from './utility/data.js';
import { extractKeywords, searchImagesWithMetadata, searchVideosOnPexels } from './utility/background.js';
import authRoutes from './utility/authRoutes.js';
import { authenticateToken } from './utility/auth.js';
import { initDB, getUserVideos, deleteUserVideo, findVideoByKey, createAnalyticsJob, addFeedback } from './utility/db.js';
import { logger } from './utility/logger.js';
import { recordRequest, recordError, getMetricsSummary } from './utility/metrics.js';
import { sendWebhookNotification } from './utility/webhooks.js';
import adminRoutes from './utility/adminRoutes.js';
import { validateSafeUrl } from "./utility/validation.js";
import { wafMiddleware } from './utility/waf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3001;
const progressEmitter = new EventEmitter();

const sanitizeFilename = (name) => {
  return name.replace(/[^a-z0-9.]/gi, '_').replace(/_{2,}/g, '_');
};

const safePath = (baseDir, userInput) => {
  const resolved = path.resolve(baseDir, userInput);
  const normalizedBase = path.resolve(baseDir);
  if (!resolved.startsWith(normalizedBase + path.sep) && resolved !== normalizedBase) {
    return null;
  }
  return resolved;
};

const ALLOWED_VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/x-matroska'];
const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const ALLOWED_AUDIO_MIMES = ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg', 'audio/aac', 'audio/m4a', 'audio/x-m4a'];
const ALLOWED_BACKGROUND_MIMES = [...ALLOWED_VIDEO_MIMES, ...ALLOWED_IMAGE_MIMES];

const backgroundStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = 'Data/Background_Video/uploads';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safeName = sanitizeFilename(file.originalname);
    cb(null, `${Date.now()}_${safeName}`);
  }
});
const uploadBackground = multer({
  storage: backgroundStorage,
  limits: { fileSize: 50 * 1024 * 1024 }, // Limit 50MB
  fileFilter: (req, file, cb) => {
    if (ALLOWED_BACKGROUND_MIMES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Invalid file type: ${file.mimetype}. Allowed: video/image files only.`), false);
    }
  }
});

const audioStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = 'Data/audio/custom';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safeName = sanitizeFilename(file.originalname);
    cb(null, `${Date.now()}_${safeName}`);
  }
});
const uploadAudio = multer({
  storage: audioStorage,
  limits: { fileSize: 100 * 1024 * 1024 }, // Limit 100MB
  fileFilter: (req, file, cb) => {
    if (ALLOWED_AUDIO_MIMES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Invalid file type: ${file.mimetype}. Allowed: audio files only.`), false);
    }
  }
});

const redisOptions = {
  maxRetriesPerRequest: null,
  retryStrategy(times) {
    if (times % 10 === 0) {
      console.warn('[Redis] Warning: Unable to connect to Redis. BullMQ requires Redis to function. Please ensure local Redis is running on port 6379.');
    }
    return Math.min(times * 1000, 10000); // Backoff up to 10 seconds between retries
  }
};

const connection = process.env.REDIS_URL
  ? new IORedis(process.env.REDIS_URL, { ...redisOptions, tls: process.env.REDIS_URL.startsWith('rediss://') ? {} : undefined })
  : new IORedis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
    ...redisOptions
  });

connection.on('error', (err) => {
  if (err.code === 'ECONNREFUSED') return;
  console.error('[Redis Error]', err);
});

const videoQueue = new Queue('video-queue', { connection });
console.log('Server connected to video-queue.');

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost:3001', 'https://modhtom2-qvm.hf.space'];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  }
}));

if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    if (req.header('x-forwarded-proto') !== 'https') {
      return res.redirect(`https://${req.header('host')}${req.url}`);
    }
    next();
  });
}

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

app.use(wafMiddleware);

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

const videoGenLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 20,
  message: { error: 'Too many video generation requests. Please try again later.' }
});

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many upload requests. Please try again later.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 1000 : 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' }
});

app.use(generalLimiter);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.resolve(__dirname, "public")));
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/admin/login', authLimiter);
app.use('/api/admin', adminRoutes);

app.use((req, res, next) => {
  recordRequest(req);
  logger.info(`Received ${req.method} ${req.url} from ${req.ip}`);
  next();
});

app.get("/", (req, res) => {
  res.sendFile(path.resolve(__dirname, "public/index.html"));
});

app.get('/job-status/:id', async (req, res) => {
  try {
    const jobId = req.params.id;
    const job = await videoQueue.getJob(jobId);

    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const state = await job.getState();
    const progress = job.progress;
    const result = job.returnvalue;
    const failedReason = job.failedReason;

    res.json({ id: job.id, state, progress, result, failedReason });
  } catch (error) {
    console.error(`Error in /job-status/:id:`, error);
    res.status(500).json({ error: 'Internal server error' });
  }
});


app.get('/progress', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  const sendProgress = (progress) => res.write(`data: ${JSON.stringify(progress)}\n\n`);
  progressEmitter.on('progress', sendProgress);
  req.on('close', () => progressEmitter.removeListener('progress', sendProgress));
});

app.get("/api/videos", authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const userVideos = await getUserVideos(req.user.id);
    const videos = userVideos.map(v => v.s3Key);
    res.json({ videos });
  } catch (error) {
    console.error("Video list error:", error);
    res.status(500).json({ error: "Could not list videos" });
  }
});

app.use("/videos", express.static(path.resolve(__dirname, "Output_Video")));

app.get("/video-preview/:video", (req, res) => {
  const video = req.params.video;
  const filePath = safePath(path.resolve(__dirname, "Output_Video"), video);
  if (!filePath) {
    return res.status(403).json({ error: 'Forbidden: invalid path' });
  }
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Video not found' });
  }
  res.sendFile(filePath);
});

const imageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.resolve(__dirname, 'Data/Background_Images');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}_${sanitizeFilename(file.originalname)}`);
  }
});

const uploadImage = multer({
  storage: imageStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_MIMES.includes(file.mimetype)) {
      return cb(new Error('Invalid file type.'));
    }
    cb(null, true);
  }
});

app.post('/upload-image', uploadLimiter, uploadImage.single("image"), (req, res) => {
  if (!req.file) {
    return res.status(400).send('No image uploaded.');
  }
  res.json({ imagePath: req.file.path.split(path.sep).join('/') });
});

app.get("/Output_Video/:video", (req, res) => {
  const video = req.params.video;
  const filePath = safePath(path.resolve(__dirname, "Output_Video"), video);
  if (!filePath) {
    return res.status(403).json({ error: 'Forbidden: invalid path' });
  }
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Video not found' });
  }

  if (req.query.download) {
    res.download(filePath);
  } else {
    res.sendFile(filePath);
  }
});

app.post("/generate-partial-video", authenticateToken, videoGenLimiter, async (req, res) => {
  try {
    const customJobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    await createAnalyticsJob(customJobId, req.user.id, 'partial', req.body);
    const job = await videoQueue.add('process-video', { type: 'partial', videoData: req.body, userId: req.user.id }, { jobId: customJobId });
    logger.info(`Queued partial video job ${job.id} for user ${req.user.id}`);
    res.status(202).json({ message: "Queued", jobId: job.id });
  } catch (error) {
    recordError();
    logger.error(`Partial Video Queue error: ${error.message}`);
    sendWebhookNotification('API_ERROR', { type: 'video_queue_partial', error: error.message, userId: req.user.id });
    res.status(500).json({ error: 'Failed to queue video generation.', details: error.message });
  }
});

app.post("/generate-full-video", authenticateToken, videoGenLimiter, async (req, res) => {
  try {
    const customJobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    await createAnalyticsJob(customJobId, req.user.id, 'full', req.body);
    const job = await videoQueue.add('process-video', { type: 'full', videoData: req.body, userId: req.user.id }, { jobId: customJobId });
    logger.info(`Queued full video job ${job.id} for user ${req.user.id}`);
    res.status(202).json({ message: "Queued", jobId: job.id });
  } catch (error) {
    recordError();
    logger.error(`Full Video Queue error: ${error.message}`);
    sendWebhookNotification('API_ERROR', { type: 'video_queue_full', error: error.message, userId: req.user.id });
    res.status(500).json({ error: 'Failed to queue video generation.', details: error.message });
  }
});

app.get('/api/suggest-backgrounds', authenticateToken, async (req, res) => {
  const { surahNumber, startVerse, endVerse, crop, excludeIds, page, query } = req.query;
  const pageNum = parseInt(page) || 1;
  const exclude = excludeIds ? excludeIds.split(',').filter(Boolean) : [];

  try {
    let keywords;
    if (query && query.trim() !== '') {
      keywords = [query.trim()];
    } else {
      const surah = parseInt(surahNumber);
      if (isNaN(surah) || surah < 1 || surah > 114) {
        return res.status(400).json({ error: 'Invalid surah number (must be 1-114)' });
      }
      const start = parseInt(startVerse) || 1;
      const end = parseInt(endVerse) || start;
      try {
        const { combinedTranslation } = await getSurahDataRange(surah, start, end, null, "quran-simple", "en.sahih", null, true);
        keywords = extractKeywords(combinedTranslation, surah);
      } catch (err) {
        console.warn('Fallback: Failed to get translation for keywords', err.message);
        keywords = ['islam', 'quran', 'mosque'];
      }
    }

    const images = await searchImagesWithMetadata(keywords, 15, crop || 'landscape', exclude, pageNum);
    
    let videos = [];
    if (process.env.PEXELS_API_KEY) {
        videos = await searchVideosOnPexels(keywords, 6, crop || 'landscape', exclude, pageNum);
    }

    const mixed = [];
    let i = 0, j = 0;
    while (i < images.length || j < videos.length) {
        if (j < videos.length && (i >= images.length || Math.random() > 0.6))
          mixed.push(videos[j++]);
        else if (i < images.length)
          mixed.push(images[i++]);
    }

    res.json({ images: mixed, keywords });
  } catch (error) {
    console.error("Suggest backgrounds error:", error);
    res.status(500).json({ error: 'Failed to fetch background suggestions' });
  }
});

app.post('/api/unsplash-download', authenticateToken, async (req, res) => {
  const { downloadLocation } = req.body;

  if (!downloadLocation)
    return res.status(400).json({ error: 'Missing downloadLocation' });

  const ssrfError = await validateSafeUrl(downloadLocation);
  if (ssrfError) {
    return res.status(400).json({ error: ssrfError });
  }

  if (!process.env.UNSPLASH_ACCESS_KEY)
    return res.status(500).json({ error: 'Unsplash key not configured' });

  try {
    await axios.get(downloadLocation, {
      headers: {
        Authorization: `Client-ID ${process.env.UNSPLASH_ACCESS_KEY}`,
        'User-Agent': 'QuranVideoMaker/1.0'
      }
    });
    res.json({ success: true });
  } catch (error) {
    console.error("Unsplash download trigger error:", error.message);
    res.json({ success: false });
  }
});

app.get('/api/surah-verses-text', async (req, res) => {
  const { surahNumber, startVerse, endVerse } = req.query;
  const surah = parseInt(surahNumber);
  const start = parseInt(startVerse);
  const end = parseInt(endVerse);

  if (isNaN(surah) || isNaN(start) || isNaN(end)) {
    return res.status(400).json({ error: 'Invalid parameters: must be numbers' });
  }
  if (surah < 1 || surah > 114) {
    return res.status(400).json({ error: 'Invalid surah number (must be 1-114)' });
  }
  if (start < 1 || end < start || end > 300) {
    return res.status(400).json({ error: 'Invalid verse range' });
  }

  try {
    const { combinedText } = await getSurahDataRange(
      surah, start, end,
      null, "quran-simple", null, null, true
    );
    res.json({ verses: combinedText.split('\n').filter(Boolean) });
  } catch (error) {
    console.error("Error fetching text:", error);
    res.status(500).json({ error: 'Failed to fetch text' });
  }
});

app.get("/videos/*", async (req, res) => {
  const fileKey = req.params[0];
  if (!fileKey || fileKey.includes('..') || fileKey.startsWith('/') || fileKey.startsWith('http')) {
    return res.status(400).json({ error: 'Invalid file key' });
  }
  if (!process.env.R2_PUBLIC_URL) {
    return res.status(500).json({ error: 'Storage not configured' });
  }
  const publicUrl = `${process.env.R2_PUBLIC_URL}/${encodeURI(fileKey)}`;
  try {
    const proxyHeaders = {};
    if (req.headers.range) {
      proxyHeaders.Range = req.headers.range;
    }

    const r2Response = await axios.get(publicUrl, {
      responseType: 'stream',
      headers: proxyHeaders,
      validateStatus: (status) => status < 500,
    });

    const fwd = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    fwd.forEach(h => {
      if (r2Response.headers[h]) res.setHeader(h, r2Response.headers[h]);
    });

    if (!res.getHeader('content-type')) {
      res.setHeader('Content-Type', 'video/mp4');
    }
    res.setHeader('Accept-Ranges', 'bytes');

    if (req.query.download) {
      const filename = fileKey.split('/').pop();
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    }

    res.status(r2Response.status);
    r2Response.data.pipe(res);
  } catch (err) {
    console.error('Video proxy error:', err.message);
    res.status(502).json({ error: 'Failed to load video' });
  }
});

app.post('/api/feedback', authenticateToken, async (req, res) => {
  const { type, content } = req.body;
  if (!type || !content) {
    return res.status(400).json({ error: 'Missing feedback type or content' });
  }

  try {
    const newFeedback = await addFeedback(req.user.id, req.user.username, type, content);
    await sendWebhookNotification('USER_FEEDBACK', {
      id: newFeedback.id,
      userId: newFeedback.userId,
      username: newFeedback.username,
      type: newFeedback.type,
      content: newFeedback.content,
      timestamp: new Date().toISOString()
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Feedback save error:', error);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

app.delete('/api/videos/*', authenticateToken, async (req, res) => {
  const fileKey = req.params[0];
  if (!fileKey || fileKey.includes('..') || !fileKey.startsWith('videos/')) {
    console.warn(`Invalid delete attempt:${fileKey}, from user ${req.user.id}`);
    return res.status(403).json({ error: 'Forbidden: invalid file key' });
  }

  const video = await findVideoByKey(fileKey);
  if (!video || video.userId !== req.user.id) {
    return res.status(403).json({ error: 'Forbidden: you do not own this video' });
  }

  try {
    await deleteFromStorage(fileKey);
    await deleteUserVideo(req.user.id, fileKey);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Failed to delete remote file' });
  }
});

app.post('/upload-background', authenticateToken, uploadLimiter, uploadBackground.single('backgroundFile'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

  const localPath = req.file.path.split(path.sep).join('/');
  const filename = path.basename(localPath);
  const r2Key = `uploads/backgrounds/${filename}`;

  try {
    await uploadToStorage(localPath, r2Key, req.file.mimetype);
    res.json({ backgroundPath: r2Key, isRemote: true });
  } catch (error) {
    console.error("R2 Upload Failed:", error);
    res.status(500).json({ error: "Failed to upload background" });
  } finally {
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
  }
});

app.post('/upload-audio', authenticateToken, uploadLimiter, uploadAudio.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio uploaded.' });

  const localPath = req.file.path.split(path.sep).join('/');
  const filename = path.basename(localPath);
  const r2Key = `uploads/audio/${filename}`;

  try {
    await uploadToStorage(localPath, r2Key, req.file.mimetype);
    console.log('Audio moved to cloud:', r2Key);
    res.json({ audioPath: r2Key, isRemote: true });
  } catch (error) {
    console.error("R2 Upload Failed:", error);
    res.status(500).json({ error: "Failed to upload audio to cloud" });
  } finally {
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
  }
});

app.get('/api/metadata', (req, res) => {
  const metadataPath = path.resolve(__dirname, 'Data/metadata.json');
  if (fs.existsSync(metadataPath)) {
    res.sendFile(metadataPath);
  } else {
    res.status(404).json({ error: "Metadata not found. Please run fetchMetaData.js" });
  }
});

const isClientAbortError = (err, req) => {
  if (req?.aborted || err?.type === 'request.aborted') return true;
  if (err?.code === 'ECONNABORTED' || err?.code === 'ECONNRESET') return true;
  const msg = err?.message || '';
  if (msg === 'Request aborted' || msg === 'Request closed') return true;
  if (req?.destroyed && !req?.complete && msg === 'Unexpected end of form') return true;
  return false;
};

app.use((err, req, res, _next) => {
  if (isClientAbortError(err, req)) {
    logger.warn(`Client aborted request on ${req.path} (${req.ip}): ${err.message}`);
    if (!res.headersSent && !res.writableEnded) {
      return res.status(499).json({ error: 'Request aborted' });
    }
    return;
  }
  recordError();
  if (res.headersSent) {
    return _next(err);
  }
  if (err instanceof multer.MulterError) {
    logger.warn(`Upload error (${req.ip}): ${err.message}`);
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err.message && err.message.includes('Invalid file type')) {
    logger.warn(`Invalid file type upload attempt (${req.ip}): ${err.message}`);
    return res.status(400).json({ error: err.message });
  }
  if (err.message === 'Not allowed by CORS') {
    logger.warn(`CORS rejection for origin check`);
    return res.status(403).json({ error: 'CORS: Origin not allowed' });
  }
  logger.error(`Unhandled Request Error: ${err.message}\nStack: ${err.stack}`);
  sendWebhookNotification('GLOBAL_ERROR', { path: req.path, error: err.message });
  res.status(500).json({ error: 'Internal server error' });
});

export { app };

if (process.env.NODE_ENV !== 'test') {
  initDB().then(() => {
    app.listen(PORT, () => {
      logger.info(`Server running on http://localhost:${PORT}`);
      sendWebhookNotification('SERVER_STARTED', { port: PORT, env: process.env.NODE_ENV });
    });
  }).catch(err => {
    logger.error(`[DB] Failed to initialize database: ${err.message}`);
    process.exit(1);
  });
}