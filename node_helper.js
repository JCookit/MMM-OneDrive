"use strict";

/**
 * @typedef {import("./types/type").OneDriveMediaItem} OneDriveMediaItem
 */

const fs = require("fs");
const { writeFile, readFile, mkdir } = require("fs/promises");
const path = require("path");
const moment = require("moment");
const { Readable } = require("stream");
const { finished } = require("stream/promises");
const { spawn } = require("child_process");
const { RE2 } = require("re2-wasm");
const NodeHelper = require("node_helper");
const Log = require("logger");
const crypto = require("crypto");

// Main process no longer imports OpenCV - all vision processing isolated in worker
const OneDrivePhotos = require("./OneDrivePhotos.js");
const { shuffle } = require("./shuffle.js");
const { error_to_string } = require("./error_to_string.js");
const { cachePath } = require("./msal/authConfig.js");
const { convertHEIC } = require("./photosConverter-node");
const { fetchToUint8Array, FetchHTTPError } = require("./fetchItem-node");

// Canvas and Sharp backends for image resizing.
const { createCanvas, loadImage } = require('canvas');
const sharp = require('sharp');
const { readFrames, writeFrame } = require('./src/resize/resize-worker');
// ExifReader no longer needed here - canvas 3.x handles EXIF orientation automatically


/**
 * Create a center fallback focal point in pixel coordinates
 * @param {Buffer} imageBuffer - Image buffer to get dimensions from
 * @param {string} method - The fallback method/reason
 * @returns {Promise<Object>} Fallback result with pixel coordinates
 */
async function createCenterFallback(imageBuffer, method) {
  try {
    // Get image dimensions using Canvas loadImage
    const img = await loadImage(imageBuffer);
    const { width, height } = img;
    
    // Create center rectangle (50% of image centered)
    const focalWidth = Math.round(width * 0.5);
    const focalHeight = Math.round(height * 0.5);
    const focalX = Math.round((width - focalWidth) / 2);
    const focalY = Math.round((height - focalHeight) / 2);
    
    return {
      focalPoint: {
        x: focalX,
        y: focalY,
        width: focalWidth,
        height: focalHeight,
        type: 'center_fallback',
        method: method
      },
      method: method
    };
  } catch (error) {
    console.warn(`[NodeHelper] Could not get image dimensions for fallback, using default: ${error.message}`);
    
    // If we can't get dimensions, use reasonable defaults (assuming common photo size)
    const defaultWidth = 1920;
    const defaultHeight = 1080;
    const focalWidth = Math.round(defaultWidth * 0.5);
    const focalHeight = Math.round(defaultHeight * 0.5);
    const focalX = Math.round((defaultWidth - focalWidth) / 2);
    const focalY = Math.round((defaultHeight - focalHeight) / 2);
    
    return {
      focalPoint: {
        x: focalX,
        y: focalY, 
        width: focalWidth,
        height: focalHeight,
        type: 'center_fallback',
        method: method
      },
      method: method
    };
  }
}


/**
 * Simple reverse geocoding using OpenStreetMap Nominatim API
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<{city?: string, state?: string, country?: string}>}
 */
const reverseGeocode = async (latitude, longitude) => {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&zoom=16&addressdetails=1&accept-language=en`;
    const https = require('https');
    
    return new Promise((resolve, reject) => {
      const options = {
        headers: {
          'User-Agent': 'MMM-OneDrive/1.0 (https://github.com/hermanho/MMM-OneDrive)',
          'Accept-Language': 'en'
        }
      };
      
      const req = https.get(url, options, (res) => {
        let data = '';
        
        res.on('data', (chunk) => {
          data += chunk;
        });
        
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const address = json.address;
            resolve({
              city: address?.city || address?.town || address?.village || address?.hamlet || address?.county,
              state: address?.state,
              country: address?.country
            });
          } catch (error) {
            resolve({});
          }
        });
      });
      
      req.on('error', (error) => {
        resolve({});
      });
      
      req.setTimeout(5000, () => {
        req.destroy();
        resolve({});
      });
    });
  } catch (error) {
    console.error('Reverse geocoding failed:', error);
    return {};
  }
};

const ONE_DAY = 24 * 60 * 60 * 1000; // 1 day in milliseconds
const DEFAULT_SCAN_INTERVAL = 1000 * 60 * 55;
const MINIMUM_SCAN_INTERVAL = 1000 * 60 * 10;
const DEFAULT_VISION_TIMEOUT_MS = 5000;
const DEFAULT_VISION_HEALTH_TIMEOUT_MS = 2000;
const VISION_HEALTH_INTERVAL_MS = 30000;
const MEMORY_TELEMETRY_INTERVAL = 10;
const DEFAULT_RESIZE_BACKEND = 'sharp';
const DEFAULT_RESIZE_WORKER_TIMEOUT_MS = 15000;
const DEFAULT_RESIZE_WORKER_MAX_JOBS = 100;
const DEFAULT_RESIZE_WORKER_MAX_RSS_MB = 750;
const CRASH_BREADCRUMB_PATH = path.resolve(__dirname, 'cache', 'crash-breadcrumbs.log');

function writeCrashBreadcrumb(stage, photo, extra = {}) {
  const payload = {
    ts: new Date().toISOString(),
    pid: process.pid,
    stage,
    filename: photo?.filename || photo?.id || photo || null,
    mimeType: photo?.mimeType || null,
    index: photo?._indexOfPhotos,
    rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    ...extra
  };
  const line = `[NodeHelper] CRASH_BREADCRUMB ${JSON.stringify(payload)}`;

  console.log(line);

  try {
    fs.mkdirSync(path.dirname(CRASH_BREADCRUMB_PATH), { recursive: true });
    fs.appendFileSync(CRASH_BREADCRUMB_PATH, `${line}\n`);
  } catch (error) {
    console.warn(`[NodeHelper] Failed to write crash breadcrumb: ${error.message}`);
  }
}

function getResizeConfig(config = {}) {
  const resizeConfig = config.imageResize || {};
  const backend = String(
    resizeConfig.backend || config.resizeBackend || DEFAULT_RESIZE_BACKEND
  ).toLowerCase();
  const workerTimeoutMs = Number(resizeConfig.workerTimeoutMs);
  const workerMaxJobs = Number(resizeConfig.workerMaxJobs);
  const workerMaxRssMB = Number(resizeConfig.workerMaxRssMB);

  return {
    backend: backend === 'canvas'
      ? 'canvas'
      : backend === 'onedrivethumbnail'
        ? 'onedriveThumbnail'
        : backend === 'sharpworker'
          ? 'sharpWorker'
          : 'sharp',
    sharpCache: resizeConfig.sharpCache !== undefined ? resizeConfig.sharpCache !== false : false,
    sharpConcurrency: Number.isFinite(Number(resizeConfig.sharpConcurrency))
      ? Math.max(1, Math.floor(Number(resizeConfig.sharpConcurrency)))
      : 1,
    workerTimeoutMs: Number.isFinite(workerTimeoutMs)
      ? Math.max(1000, Math.floor(workerTimeoutMs))
      : DEFAULT_RESIZE_WORKER_TIMEOUT_MS,
    workerMaxJobs: Number.isFinite(workerMaxJobs)
      ? Math.max(1, Math.floor(workerMaxJobs))
      : DEFAULT_RESIZE_WORKER_MAX_JOBS,
    workerMaxRssMB: Number.isFinite(workerMaxRssMB)
      ? Math.max(128, Math.floor(workerMaxRssMB))
      : DEFAULT_RESIZE_WORKER_MAX_RSS_MB
  };
}

function getOneDriveThumbnailSize(config = {}) {
  const width = Math.max(1, Math.floor(Number(config.showWidth || config.showHeight || 0)));
  const height = Math.max(1, Math.floor(Number(config.showHeight || config.showWidth || 0)));

  if (!width || !height) {
    return null;
  }

  return `c${width}x${height}`;
}

function getSharpFallbackResizeConfig(config = {}) {
  return {
    ...config,
    imageResize: {
      ...(config.imageResize || {}),
      backend: 'sharp'
    },
    resizeBackend: 'sharp'
  };
}

function configureSharpForResize(config = {}) {
  const resizeConfig = getResizeConfig(config);

  if (!resizeConfig.sharpCache) {
    sharp.cache(false);
  }

  sharp.concurrency(resizeConfig.sharpConcurrency);
}

function getOrientedSharpDimensions(metadata) {
  const width = metadata?.width || 0;
  const height = metadata?.height || 0;
  const orientation = metadata?.orientation || 1;

  if (orientation >= 5 && orientation <= 8) {
    return { width: height, height: width };
  }

  return { width, height };
}

/**
 * Canvas-based image resizing.
 * Note: Canvas 3.x automatically applies EXIF orientation during loadImage(),
 * so no manual rotation is needed. img.width/height are already correct.
 * @param {Buffer} imageBuffer - Original image buffer from fetchToUint8Array
 * @param {Object} photo - Photo metadata for logging and updating
 * @param {Object} config - Configuration with showWidth/showHeight
 * @returns {Promise<Buffer>} Resized image buffer as JPEG
 */
async function resizeImageCarefully(imageBuffer, photo, config) {
  const resizeConfig = getResizeConfig(config);

  if (resizeConfig.backend === 'sharp') {
    return resizeImageWithSharp(imageBuffer, photo, config);
  }

  if (resizeConfig.backend === 'sharpWorker') {
    throw new Error('sharpWorker backend requires node helper worker management');
  }

  return resizeImageWithCanvas(imageBuffer, photo, config);
}

async function resizeImageWithCanvas(imageBuffer, photo, config) {
  try {
    const startMemory = process.memoryUsage();
    const { showWidth, showHeight } = config;

    // Load image into Canvas (canvas 3.x auto-applies EXIF orientation)
    writeCrashBreadcrumb('canvas_loadImage_start', photo, { inputBytes: imageBuffer.length });
    const img = await loadImage(imageBuffer);
    writeCrashBreadcrumb('canvas_loadImage_done', photo, { width: img.width, height: img.height });
    const originalWidth = img.width;
    const originalHeight = img.height;
    console.log(`[NodeHelper] 🖼️ Original ${photo.filename}: ${originalWidth}x${originalHeight} (${Math.round(imageBuffer.length / 1024)}KB)`);
    
    // Calculate final output dimensions
    const { width: targetWidth, height: targetHeight } = calculateResizeDimensions(
      originalWidth, originalHeight, showWidth, showHeight
    );
    
    console.log(`[NodeHelper] 🎯 Target dimensions: ${targetWidth}x${targetHeight}`);
    
    // Create canvas and scale the already-correctly-oriented image
    writeCrashBreadcrumb('canvas_draw_start', photo, { targetWidth, targetHeight });
    const finalCanvas = createCanvas(targetWidth, targetHeight);
    const finalCtx = finalCanvas.getContext('2d');
    finalCtx.drawImage(img, 0, 0, targetWidth, targetHeight);
    writeCrashBreadcrumb('canvas_draw_done', photo, { targetWidth, targetHeight });
    
    // Convert to JPEG buffer with high quality for vision processing
    writeCrashBreadcrumb('canvas_toBuffer_start', photo, { targetWidth, targetHeight });
    const resized = finalCanvas.toBuffer('image/jpeg', { quality: 0.95 });
    writeCrashBreadcrumb('canvas_toBuffer_done', photo, { outputBytes: resized.length });
    
    console.log(`[NodeHelper] 📏 Final result ${photo.filename}: ${targetWidth}x${targetHeight} (${Math.round(resized.length / 1024)}KB)`);
    
    // Update photo metadata with the actual resized dimensions
    if (photo.mediaMetadata) {
      photo.mediaMetadata.width = targetWidth;
      photo.mediaMetadata.height = targetHeight;
      console.log(`[NodeHelper] 📊 Updated metadata: ${photo.filename} dimensions to ${targetWidth}x${targetHeight}`);
    }

    const endMemory = process.memoryUsage();
    const memoryDelta = endMemory.heapUsed - startMemory.heapUsed;
    if (memoryDelta > 10 * 1024 * 1024) { // Log if > 10MB memory delta
      console.log(`[NodeHelper] 🧠 Memory delta for ${photo.filename}: ${Math.round(memoryDelta / 1024 / 1024)}MB`);
    }
    
    return resized;
  } catch (error) {
    console.error(`[NodeHelper] ❌ Failed to resize with canvas ${photo.filename}:`, error.message);
    console.error(`[NodeHelper] ❌ Stack trace:`, error.stack);
    throw error;
  }
}

async function resizeImageWithSharp(imageBuffer, photo, config) {
  try {
    writeCrashBreadcrumb('sharp_resize_start', photo, { inputBytes: imageBuffer.length });
    configureSharpForResize(config);

    const { showWidth, showHeight } = config;
    writeCrashBreadcrumb('sharp_create_pipeline_start', photo);
    const image = sharp(imageBuffer, { failOn: 'none' }).rotate();
    writeCrashBreadcrumb('sharp_create_pipeline_done', photo);
    writeCrashBreadcrumb('sharp_metadata_start', photo);
    const metadata = await image.metadata();
    writeCrashBreadcrumb('sharp_metadata_done', photo, {
      width: metadata?.width || null,
      height: metadata?.height || null,
      orientation: metadata?.orientation || null
    });
    const { width: originalWidth, height: originalHeight } = getOrientedSharpDimensions(metadata);

    if (!originalWidth || !originalHeight) {
      throw new Error('Sharp could not read image dimensions');
    }

    console.log(`[NodeHelper] 🖼️ Original ${photo.filename}: ${originalWidth}x${originalHeight} (${Math.round(imageBuffer.length / 1024)}KB)`);

    const { width: targetWidth, height: targetHeight } = calculateResizeDimensions(
      originalWidth, originalHeight, showWidth, showHeight
    );

    console.log(`[NodeHelper] 🎯 Target dimensions: ${targetWidth}x${targetHeight} using sharp`);

    writeCrashBreadcrumb('sharp_toBuffer_start', photo, { targetWidth, targetHeight });
    const resized = await image
      .resize({
        width: targetWidth,
        height: targetHeight,
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({ quality: 95 })
      .toBuffer();
    writeCrashBreadcrumb('sharp_toBuffer_done', photo, { outputBytes: resized.length });

    console.log(`[NodeHelper] 📏 Final result ${photo.filename}: ${targetWidth}x${targetHeight} (${Math.round(resized.length / 1024)}KB)`);

    if (photo.mediaMetadata) {
      photo.mediaMetadata.width = targetWidth;
      photo.mediaMetadata.height = targetHeight;
      console.log(`[NodeHelper] 📊 Updated metadata: ${photo.filename} dimensions to ${targetWidth}x${targetHeight}`);
    }

    return resized;
  } catch (error) {
    console.error(`[NodeHelper] ❌ Failed to resize with sharp ${photo.filename}:`, error.message);
    console.error(`[NodeHelper] ❌ Stack trace:`, error.stack);
    throw error;
  }
}

/**
 * Calculate resize dimensions maintaining aspect ratio
 * @param {number} originalWidth 
 * @param {number} originalHeight 
 * @param {number} maxWidth 
 * @param {number} maxHeight 
 * @returns {{width: number, height: number}}
 */
function calculateResizeDimensions(originalWidth, originalHeight, maxWidth, maxHeight) {
  if (!maxWidth && !maxHeight) {
    return { width: originalWidth, height: originalHeight };
  }
  
  const aspectRatio = originalWidth / originalHeight;
  let targetWidth = originalWidth;
  let targetHeight = originalHeight;
  
  // Fit inside bounds while maintaining aspect ratio
  if (maxWidth && targetWidth > maxWidth) {
    targetWidth = maxWidth;
    targetHeight = Math.round(maxWidth / aspectRatio);
  }
  
  if (maxHeight && targetHeight > maxHeight) {
    targetHeight = maxHeight;
    targetWidth = Math.round(maxHeight * aspectRatio);
  }
  
  // Don't upscale small images
  if (targetWidth > originalWidth || targetHeight > originalHeight) {
    targetWidth = originalWidth;
    targetHeight = originalHeight;
  }
  
  return { width: targetWidth, height: targetHeight };
}

/**
 * Monitor memory usage and log warnings if high
 */
function logMemoryUsage(context = '') {
  const usage = process.memoryUsage();
  const heapMB = Math.round(usage.heapUsed / 1024 / 1024);
  const externalMB = Math.round(usage.external / 1024 / 1024);
  const totalMB = heapMB + externalMB;
  
  if (totalMB > 500) { // Log if total memory > 500MB
    console.warn(`[NodeHelper] 🧠 High memory usage${context ? ' during ' + context : ''}: Heap ${heapMB}MB + External ${externalMB}MB = ${totalMB}MB total`);
    
    // Suggest garbage collection if memory is very high
    if (totalMB > 300 && global.gc) {
      console.log(`[NodeHelper] 🧹 Triggering garbage collection due to high memory usage`);
      global.gc();
    }
  } else if (context && totalMB > 100) { // Log medium usage for specific contexts
    console.log(`[NodeHelper] 📊 Memory usage${context ? ' during ' + context : ''}: ${totalMB}MB total`);
  }
  
  return { heapMB, externalMB, totalMB };
}

function createStaticVisionFallback(method, extra = {}) {
  return {
    focalPoint: null,
    method,
    animationType: 'static',
    animationReason: method,
    colorAnalysis: null,
    debugImageBuffer: null,
    visionFallback: true,
    ...extra
  };
}

function formatMemoryUsage(usage) {
  const procMemory = readProcStatusMemory();
  return {
    rssMB: Math.round(usage.rss / 1024 / 1024),
    heapUsedMB: Math.round(usage.heapUsed / 1024 / 1024),
    heapTotalMB: Math.round(usage.heapTotal / 1024 / 1024),
    externalMB: Math.round(usage.external / 1024 / 1024),
    arrayBuffersMB: Math.round((usage.arrayBuffers || 0) / 1024 / 1024),
    ...procMemory
  };
}

function readProcStatusMemory(pid = 'self') {
  if (process.platform !== 'linux') {
    return {};
  }

  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const wanted = new Map([
      ['VmRSS', 'procVmRssMB'],
      ['VmHWM', 'procVmHwmMB'],
      ['RssAnon', 'procRssAnonMB'],
      ['RssFile', 'procRssFileMB'],
      ['RssShmem', 'procRssShmemMB'],
      ['VmData', 'procVmDataMB'],
      ['VmSwap', 'procVmSwapMB']
    ]);
    const parsed = {};

    for (const line of status.split('\n')) {
      const match = /^([A-Za-z_]+):\s+(\d+)\s+kB/.exec(line);
      if (!match || !wanted.has(match[1])) {
        continue;
      }
      parsed[wanted.get(match[1])] = Math.round(Number(match[2]) / 1024);
    }

    return parsed;
  } catch (error) {
    return {};
  }
}

function normalizeIpcBuffer(value) {
  if (!value) {
    return null;
  }

  if (Buffer.isBuffer(value)) {
    return value;
  }

  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }

  if (value?.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }

  if (value?.data instanceof Uint8Array) {
    return Buffer.from(value.data);
  }

  return null;
}

function getDetailedMemorySnapshot() {
  return formatMemoryUsage(process.memoryUsage());
}

function diffMemorySnapshots(after, before) {
  const fields = [
    'rssMB',
    'heapUsedMB',
    'externalMB',
    'arrayBuffersMB',
    'procRssAnonMB',
    'procRssFileMB',
    'procRssShmemMB',
    'procVmDataMB',
    'procVmSwapMB'
  ];
  const diff = {};

  for (const field of fields) {
    if (Number.isFinite(after?.[field]) && Number.isFinite(before?.[field])) {
      diff[field] = after[field] - before[field];
    }
  }

  return diff;
}

function createPhotoPipelineTelemetry(photo, config) {
  const startedAt = Date.now();
  const startMemory = getDetailedMemorySnapshot();
  let previousMemory = startMemory;
  const stages = [];

  return {
    mark(stage, extra = {}) {
      const memory = getDetailedMemorySnapshot();
      stages.push({
        stage,
        elapsedMs: Date.now() - startedAt,
        memory,
        deltaFromStartMB: diffMemorySnapshots(memory, startMemory),
        deltaFromPreviousMB: diffMemorySnapshots(memory, previousMemory),
        ...extra
      });
      previousMemory = memory;
    },
    flush(outcome = 'ok', extra = {}) {
      const memory = getDetailedMemorySnapshot();
      const telemetry = {
        outcome,
        totalElapsedMs: Date.now() - startedAt,
        filename: photo?.filename || null,
        photoId: photo?.id || null,
        source: {
          type: photo?._sharedAlbumKey ? 'sharedAlbum' : photo?._folderId ? 'folder' : 'album',
          name: photo?._folderTitle || photo?._albumTitle || null,
          id: photo?._sharedAlbumKey || photo?._folderId || photo?._albumId || null,
          driveId: photo?.parentReference?.driveId || null,
          itemId: photo?._driveItemId || photo?.id || null
        },
        mimeType: photo?.mimeType || null,
        currentIndex: photo?._indexOfPhotos,
        configuredSize: {
          showWidth: config?.showWidth || null,
          showHeight: config?.showHeight || null,
          resizeBackend: getResizeConfig(config).backend
        },
        finalMemory: memory,
        totalDeltaMB: diffMemorySnapshots(memory, startMemory),
        stages,
        ...extra
      };
      console.log(`[NodeHelper] PIPELINE_TELEMETRY ${photo?.filename || photo?.id || 'unknown'}: ${JSON.stringify(telemetry)}`);
    }
  };
}

/**
 * @type {OneDrivePhotos}
 */
let oneDrivePhotosInstance = null;

const nodeHelperObject = {
  /** @type {OneDriveMediaItem[]} */
  localPhotoList: [],
  /** @type {number} */
  localPhotoPntr: 0,
  uiRunner: null,
  moduleSuspended: false,
  visionWorker: null,
  visionWorkerReady: false,
  visionRequestId: 0,
  visionRequests: new Map(),
  visionWorkerRestarting: false,
  visionWorkerBusy: false,
  resizeWorker: null,
  resizeWorkerReady: false,
  resizeWorkerBusy: false,
  resizeWorkerRestarting: false,
  resizeWorkerJobsCompleted: 0,
  resizeRequestId: 0,
  resizeRequests: new Map(),
  photosProcessedSinceTelemetry: 0,
  start: function () {
    this.log_info("Starting module helper");
    this.config = {};
    this.scanTimer = null;
    /** @type {microsoftgraph.DriveItem} */
    this.selectedAlbums = [];
    /** @type {microsoftgraph.DriveItem} */
    this.selectedFolders = [];
    this.selectedSharedAlbums = [];
    this.localPhotoList = [];
    this.photoRefreshPointer = 0;
    this.queue = null;
    this.initializeTimer = null;
    this.visionWorker = null;
    this.visionWorkerReady = false;
    this.visionWorkerRestarting = false;
    this.visionWorkerBusy = false;
    this.visionRequests = new Map();
    this.visionRequestId = 0;
    this.resizeWorker = null;
    this.resizeWorkerReady = false;
    this.resizeWorkerBusy = false;
    this.resizeWorkerRestarting = false;
    this.resizeWorkerJobsCompleted = 0;
    this.resizeRequests = new Map();
    this.resizeRequestId = 0;
    this.photosProcessedSinceTelemetry = 0;
    
    // Track previous animation type for variety
    this.previousAnimationType = 'static'; // Default to static for first photo

    this.CACHE_ALBUMNS_PATH = path.resolve(this.path, "cache", "selectedAlbumsCache.json");
    this.CACHE_SHARED_ALBUMS_PATH = path.resolve(this.path, "cache", "selectedSharedAlbumsCache.json");
    this.CACHE_FOLDERS_PATH = path.resolve(this.path, "cache", "selectedFoldersCache.json");
    this.CACHE_PHOTOLIST_PATH = path.resolve(this.path, "cache", "photoListCache.json");
    this.CACHE_CONFIG = path.resolve(this.path, "cache", "config.json");
    
    // Initialize vision worker process
    // this.initializeVisionWorker();
    
    this.log_info("Started");
  },

  socketNotificationReceived: async function (notification, payload) {
    this.log_debug("notification received", notification);
    switch (notification) {
      case "INIT":
        this.initializeAfterLoading(payload);
        break;
      case "IMAGE_LOADED":
        {
          this.log_debug("Image loaded:", payload);
        }
        break;
      case "FRONTEND_TELEMETRY":
        console.log("[NodeHelper] FRONTEND_TELEMETRY", JSON.stringify(payload));
        break;
      case "MODULE_SUSPENDED":
        console.log("[NodeHelper] 💤 Module suspended");
        this.moduleSuspended = true;
        // No timer to stop in request-driven mode
        break;
      case "MODULE_RESUMED":
        console.log("[NodeHelper] 🔄 Module resumed");
        this.moduleSuspended = false;
        // No timer to resume in request-driven mode
        break;
      case "NEXT_PHOTO":
        if (!this.moduleSuspended) {
          console.log("[NodeHelper] ➤ Frontend requesting next photo");
          await this.processNextPhotoRequest();
        } else {
          console.log("[NodeHelper] ⏸ Module suspended, ignoring photo request");
        }
        break;
      default:
        this.log_error("Unknown notification received", notification);
    }
  },

  /**
   * Parse and route vision worker log messages to appropriate console methods
   * @param {string} logLine - Raw log line from vision worker
   */
  routeWorkerLogMessage: function(logLine) {
    // Extract log level from worker message patterns
    // Look for console.debug, console.log, console.warn, console.error patterns
    
    // Handle stderr messages - these are usually errors or important warnings
    if (logLine.includes('[STDERR]')) {
      // Still check for debug patterns in stderr (some debugging might go to stderr)
      if (logLine.includes('📊 Mat created') || 
          logLine.includes('🗑️ Mat released') || 
          logLine.includes('💾 Memory stats')) {
        console.debug(`[Vision Worker] ${logLine}`);
        return;
      }
      // Most stderr messages should be errors or warnings
      console.error(`[Vision Worker] ${logLine}`);
      return;
    }
    
    // Check WARNING and ERROR patterns FIRST (higher priority than debug)
    
    // Error level patterns (actual errors and failures)
    if (logLine.includes('❌') || 
        logLine.includes('ERROR') || 
        logLine.includes('Error:') ||
        logLine.includes('Failed to') ||
        logLine.includes('Uncaught exception') ||
        logLine.includes('Unhandled rejection') ||
        logLine.includes('initialization failed') ||
        logLine.includes('processing failed')) {
      console.error(`[Vision Worker] ${logLine}`);
      return;
    }
    
    // Warning level patterns (important issues but not errors)
    if (logLine.includes('⚠️') || 
        logLine.includes('🚨') ||
        logLine.includes('Warning:') ||
        logLine.includes('WARN') ||
        logLine.includes('Mat leak') ||
        logLine.includes('Debug image creation failed')) {
      console.warn(`[Vision Worker] ${logLine}`);
      return;
    }
    
    // Debug level patterns (most verbose processing details) - checked AFTER warnings/errors
    if (logLine.includes('📊 Mat created') || 
        logLine.includes('🗑️ Mat released') || 
        logLine.includes('⏭️ Mat already released') || 
        logLine.includes('💾 Memory stats') ||
        logLine.includes('Creating YOLO blob') ||
        logLine.includes('YOLO blob created successfully') ||
        logLine.includes('Running YOLO inference') ||
        logLine.includes('YOLO inference completed') ||
        logLine.includes('YOLO found') ||
        logLine.includes('Filtered out') ||
        logLine.includes('Loading image from buffer') ||
        logLine.includes('Converted serialized buffer') ||
        logLine.includes('Received message:') ||
        logLine.includes('🎯 Starting complete image processing') ||
        logLine.includes('Face detection enabled:') ||
        logLine.includes('🔄 Starting complete vision pipeline') ||
        logLine.includes('Step 1: Attempting face detection') ||
        logLine.includes('Face detection found') ||
        logLine.includes('Step 2: Creating focal point') ||
        logLine.includes('Face-based focal point created') ||
        logLine.includes('Step 3: No faces found') ||
        logLine.includes('Step 4: No focal point found') ||
        logLine.includes('Interest-based focal point found') ||
        logLine.includes('Creating debug image') ||
        logLine.includes('Debug image created successfully') ||
        logLine.includes('🧹 Emergency cleanup completed') ||
        logLine.includes('[FaceDetector]') && (
          logLine.includes('Creating') ||
          logLine.includes('blob created') ||
          logLine.includes('Running') ||
          logLine.includes('inference completed') ||
          logLine.includes('found') && logLine.includes('faces') ||
          logLine.includes('Filtered') ||
          logLine.includes('Loading image') ||
          logLine.includes('already released')
        ) ||
        // MatManager debug messages (only those without warning/error symbols)
        logLine.includes('[MatManager]') && (
          logLine.includes('📊') ||
          logLine.includes('🗑️') ||
          logLine.includes('⏭️') ||
          logLine.includes('💾') ||
          logLine.includes('🧹')
        ) ||
        logLine.includes('[VisionWorker]') && (
          logLine.includes('Received message') ||
          logLine.includes('Starting complete') ||
          logLine.includes('Face detection enabled') ||
          logLine.includes('Starting complete vision') ||
          logLine.includes('Step ') ||
          logLine.includes('focal point') ||
          logLine.includes('debug image')
        )) {
      console.debug(`[Vision Worker] ${logLine}`);
      return;
    }
    
    // Default to regular log for everything else (startup messages, results, etc.)
    console.log(`[Vision Worker] ${logLine}`);
  },

  // ==================== VISION WORKER PROCESS MANAGEMENT ====================

  initializeVisionWorker: function() {
    if (this.visionWorkerRestarting) {
      console.log("[NodeHelper] Vision worker restart already in progress");
      return;
    }

    if (this.visionWorker && this.isVisionWorkerAlive()) {
      console.log(`[NodeHelper] Vision worker already running with PID ${this.visionWorker.pid}`);
      return;
    }

    console.log("[NodeHelper] Initializing vision worker process with reduced CPU priority...");
    this.visionWorkerRestarting = true;
    
    const workerPath = path.join(__dirname, 'src/vision/vision-worker.js');
    
    // Use nice command to spawn the worker with lower CPU priority
    // nice +10 = lower priority, giving UI thread higher priority for smooth animations
    try {
      this.visionWorker = spawn('nice', [
        '-n', '10',  // Set nice level to +10 (lower CPU priority)
        'node',
        '--max-old-space-size=512',  // 512MB memory limit for worker
        workerPath
      ], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc']
      });
    } catch (error) {
      this.visionWorkerRestarting = false;
      this.visionWorkerReady = false;
      console.error(`[NodeHelper] Failed to spawn vision worker: ${error.message}`);
      return;
    }

    // Forward worker stdout to main process (for unified logging)
    this.visionWorker.stdout.on('data', (data) => {
      const lines = data.toString().trim().split('\n');
      lines.forEach(line => {
        if (line.trim()) {
          this.routeWorkerLogMessage(line);
        }
      });
    });

    // Forward worker stderr to main process
    this.visionWorker.stderr.on('data', (data) => {
      const lines = data.toString().trim().split('\n');
      lines.forEach(line => {
        if (line.trim()) {
          // Route stderr messages through the same smart routing
          // but prefix them to indicate they came from stderr
          this.routeWorkerLogMessage(`[STDERR] ${line}`);
        }
      });
    });

    // Handle IPC messages from worker
    this.visionWorker.on('message', (message) => {
      this.handleVisionWorkerMessage(message);
    });

    // Handle worker process exit
    this.visionWorker.on('exit', (code, signal) => {
      console.error(`[NodeHelper] Vision worker exited: code=${code}, signal=${signal}`);
      this.visionWorkerReady = false;
      this.visionWorkerBusy = false;
      this.rejectAllVisionRequests(new Error(`Vision worker exited: code=${code}, signal=${signal}`));
      
      if (code !== 0 && !this.shuttingDown) {
        console.log("[NodeHelper] Restarting vision worker in 3 seconds...");
        setTimeout(() => {
          this.visionWorker = null;
          this.initializeVisionWorker();
        }, 3000);
      }
    });

    // Handle worker process errors
    this.visionWorker.on('error', (error) => {
      console.error("[NodeHelper] Vision worker process error:", error.message);
      this.visionWorkerReady = false;
      this.visionWorkerBusy = false;
      this.rejectAllVisionRequests(error);
    });

    console.log(`[NodeHelper] Vision worker process spawned with PID: ${this.visionWorker.pid} (nice +10 priority)`);
    this.visionWorkerRestarting = false;
    
    // Set up periodic health check to detect dead workers
    this.startVisionWorkerHealthCheck();
  },

  /**
   * Start periodic health checking of the vision worker
   */
  startVisionWorkerHealthCheck: function() {
    // Clear any existing health check
    if (this.visionWorkerHealthCheckInterval) {
      clearInterval(this.visionWorkerHealthCheckInterval);
    }

    console.log("Starting vision process health check");
    
    // Check worker health periodically. Skip while a request is active; the request timeout owns recovery.
    this.visionWorkerHealthCheckInterval = setInterval(async () => {
      if (this.visionWorkerBusy) {
        return;
      }

      if (!this.visionWorkerReady || !this.isVisionWorkerAlive()) {
        console.warn("[NodeHelper] Vision worker health check failed - process is dead");
        this.visionWorkerReady = false;
        
        // Clean up the dead worker reference
        this.visionWorker = null;
        
        // Trigger restart
        setTimeout(() => {
          this.initializeVisionWorker();
        }, 1000);
        return;
      }

      try {
        await this.sendVisionWorkerMessage(
          { type: 'HEALTH_CHECK' },
          DEFAULT_VISION_HEALTH_TIMEOUT_MS,
          { healthCheck: true }
        );
      } catch (error) {
        console.warn(`[NodeHelper] Vision worker IPC health check failed: ${error.message}`);
        this.restartVisionWorker(`health_check_failed: ${error.message}`);
      }
    }, VISION_HEALTH_INTERVAL_MS);
  },

  /**
   * Stop the vision worker health check
   */
  stopVisionWorkerHealthCheck: function() {
    if (this.visionWorkerHealthCheckInterval) {
      clearInterval(this.visionWorkerHealthCheckInterval);
      this.visionWorkerHealthCheckInterval = null;
    }
    console.log("Stopping worker process health check");
  },

  handleVisionWorkerMessage: function(message) {
    const { type, requestId } = message;
    
    switch (type) {
      case 'WORKER_READY':
        console.log("[NodeHelper] ✅ Vision worker ready");
        this.visionWorkerReady = true;
        break;
      
      case 'WORKER_ERROR':
        console.error("[NodeHelper] Vision worker initialization failed:", message.error);
        this.visionWorkerReady = false;
        break;
      
      case 'WORKER_CRASH':
        console.error("[NodeHelper] Vision worker crashed:", message.error);
        if (message.stack) {
          console.error("[NodeHelper] Crash stack:", message.stack);
        }
        this.visionWorkerReady = false;
        break;
      
      case 'FACE_DETECTION_RESULT':
      case 'FACE_DETECTION_ERROR':
      case 'PROCESSING_RESULT':
      case 'ERROR':
        this.handleVisionWorkerResponse(message);
        break;
      
      case 'HEALTH_CHECK_RESULT':
      case 'STATS_RESULT':
        this.handleVisionWorkerResponse(message);
        break;
      
      default:
        console.warn(`[NodeHelper] Unknown vision worker message type: ${type}`);
    }
  },

  handleVisionWorkerResponse: function(message) {
    const { requestId } = message;
    
    if (this.visionRequests.has(requestId)) {
      const { resolve, reject, timeout } = this.visionRequests.get(requestId);
      
      // Clear timeout
      if (timeout) {
        clearTimeout(timeout);
      }
      
      // Remove request from map
      this.visionRequests.delete(requestId);
      
      // Handle response
      if (message.type.endsWith('_ERROR')) {
        const error = new Error(message.error);
        error.stack = message.stack;
        reject(error);
      } else {
        resolve(message);
      }
    } else {
      console.warn(`[NodeHelper] Received response for unknown request ID: ${requestId}`);
    }
  },

  rejectAllVisionRequests: function(error) {
    for (const [requestId, request] of this.visionRequests.entries()) {
      if (request.timeout) {
        clearTimeout(request.timeout);
      }
      request.reject(error);
      this.visionRequests.delete(requestId);
    }
  },

  /**
   * Check if the vision worker process is actually alive
   * @returns {boolean} True if worker process is running
   */
  isVisionWorkerAlive: function() {
    if (!this.visionWorker || !this.visionWorker.pid) {
      return false;
    }
    
    try {
      // Use kill(0) to test if process exists without actually sending a signal
      process.kill(this.visionWorker.pid, 0);
      return true;
    } catch (error) {
      // ESRCH error means process doesn't exist
      if (error.code === 'ESRCH') {
        console.warn(`[NodeHelper] Vision worker PID ${this.visionWorker.pid} no longer exists`);
        this.visionWorkerReady = false;
        return false;
      }
      // Other errors (like EPERM) mean process exists but we can't signal it
      return true;
    }
  },

  sendVisionWorkerMessage: function(message, timeoutMs = DEFAULT_VISION_TIMEOUT_MS, options = {}) {
    return new Promise((resolve, reject) => {
      // Check both the ready flag AND that the process is actually alive
      if (!this.visionWorker || !this.visionWorkerReady || !this.isVisionWorkerAlive()) {
        // // If worker is dead but we didn't know it, trigger restart
        // if (this.visionWorker && !this.isVisionWorkerAlive()) {
        //   console.warn("[NodeHelper] Dead vision worker detected, triggering restart...");
        //   this.visionWorkerReady = false;
        //   setTimeout(() => {
        //     this.initializeVisionWorker();
        //   }, 1000); // Shorter delay since we detected it's already dead
        // }
        
        reject(new Error('Vision worker not available'));
        return;
      }

      if (!options.healthCheck && this.visionWorkerBusy) {
        reject(new Error('Vision worker busy'));
        return;
      }
      
      const requestId = ++this.visionRequestId;
      message.requestId = requestId;
      const requestType = message.type;
      if (!options.healthCheck) {
        this.visionWorkerBusy = true;
      }
      
      // Set up timeout
      const timeout = setTimeout(() => {
        this.visionRequests.delete(requestId);
        if (!options.healthCheck) {
          this.visionWorkerBusy = false;
        }
        const error = new Error(`Vision worker timeout after ${timeoutMs}ms`);
        error.requestId = requestId;
        error.requestType = requestType;
        reject(error);
        if (!options.healthCheck) {
          this.restartVisionWorker(`request_timeout:${requestType}:${requestId}`);
        }
      }, timeoutMs);
      
      // Store request
      this.visionRequests.set(requestId, {
        resolve: (response) => {
          if (!options.healthCheck) {
            this.visionWorkerBusy = false;
          }
          resolve(response);
        },
        reject: (error) => {
          if (!options.healthCheck) {
            this.visionWorkerBusy = false;
          }
          reject(error);
        },
        timeout
      });
      
      // Send message to worker
      try {
        this.visionWorker.send(message);
      } catch (error) {
        clearTimeout(timeout);
        this.visionRequests.delete(requestId);
        if (!options.healthCheck) {
          this.visionWorkerBusy = false;
        }
        reject(error);
      }
    });
  },

  restartVisionWorker: function(reason) {
    if (this.shuttingDown || this.visionWorkerRestarting) {
      return;
    }

    console.warn(`[NodeHelper] Restarting vision worker: ${reason}`);
    this.visionWorkerReady = false;
    this.visionWorkerBusy = false;
    this.visionWorkerRestarting = true;
    this.rejectAllVisionRequests(new Error(`Vision worker restarting: ${reason}`));

    const worker = this.visionWorker;
    this.visionWorker = null;

    if (worker && !worker.killed) {
      try {
        worker.kill('SIGTERM');
      } catch (error) {
        console.warn(`[NodeHelper] Could not terminate vision worker: ${error.message}`);
      }
    }

    setTimeout(() => {
      this.visionWorkerRestarting = false;
      this.initializeVisionWorker();
    }, 1000);
  },

  shutdownVisionWorker: function() {
    if (this.visionWorker) {
      console.log("[NodeHelper] Shutting down vision worker...");
      this.shuttingDown = true;
      this.visionWorkerReady = false;
      this.visionWorkerBusy = false;
      this.rejectAllVisionRequests(new Error('Vision worker shutting down'));
      
      // Stop health checking
      this.stopVisionWorkerHealthCheck();
      
      try {
        this.visionWorker.send({ type: 'SHUTDOWN' });
      } catch (error) {
        console.warn("[NodeHelper] Could not send shutdown message to vision worker:", error.message);
      }
      
      setTimeout(() => {
        if (this.visionWorker && !this.visionWorker.killed) {
          console.log("[NodeHelper] Force killing vision worker...");
          this.visionWorker.kill('SIGTERM');
        }
      }, 5000);
    }
  },

  // ==================== END VISION WORKER MANAGEMENT ====================

  // ==================== RESIZE WORKER PROCESS MANAGEMENT ====================

  initializeResizeWorker: function() {
    if (this.resizeWorkerRestarting) {
      console.log("[NodeHelper] Resize worker restart already in progress");
      return;
    }

    if (this.resizeWorker && this.isResizeWorkerAlive()) {
      return;
    }

    console.log("[NodeHelper] Initializing sharp resize worker process...");
    this.resizeWorkerRestarting = true;

    const workerPath = path.join(__dirname, 'src/resize/resize-worker.js');

    try {
      this.resizeWorker = spawn('node', [
        '--max-old-space-size=512',
        workerPath
      ], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'pipe']
      });
    } catch (error) {
      this.resizeWorkerRestarting = false;
      this.resizeWorkerReady = false;
      console.error(`[NodeHelper] Failed to spawn resize worker: ${error.message}`);
      return;
    }

    const spawnedWorker = this.resizeWorker;

    this.resizeWorker.stdout.on('data', (data) => {
      for (const line of data.toString().trim().split('\n')) {
        if (line.trim()) {
          console.log(`[Resize Worker] ${line}`);
        }
      }
    });

    this.resizeWorker.stderr.on('data', (data) => {
      for (const line of data.toString().trim().split('\n')) {
        if (line.trim()) {
          console.error(`[Resize Worker] [STDERR] ${line}`);
        }
      }
    });

    spawnedWorker.on('message', (message) => {
      if (this.resizeWorker === spawnedWorker) this.handleResizeWorkerMessage(message);
    });

    (async () => {
      for await (const { metadata, buffer } of readFrames(spawnedWorker.stdio[4])) {
        if (this.resizeWorker !== spawnedWorker) return;
        this.handleResizeWorkerMessage({ ...metadata, buffer });
      }
    })().catch(error => {
      if (this.resizeWorker !== spawnedWorker || this.shuttingDown) return;
      console.error('[NodeHelper] Resize worker output pipe failed:', error);
      this.restartResizeWorker('output_pipe_error');
    });

    spawnedWorker.stdin.on('error', error => {
      if (this.resizeWorker !== spawnedWorker || this.shuttingDown) return;
      console.error('[NodeHelper] Resize worker input pipe failed:', error);
      this.restartResizeWorker('input_pipe_error');
    });

    this.resizeWorker.on('exit', (code, signal) => {
      console.error(`[NodeHelper] Resize worker exited: code=${code}, signal=${signal}`);
      const isCurrentWorker = this.resizeWorker === spawnedWorker;

      if (isCurrentWorker) {
        this.resizeWorkerReady = false;
        this.resizeWorkerBusy = false;
        this.resizeWorker = null;
        this.rejectAllResizeRequests(new Error(`Resize worker exited: code=${code}, signal=${signal}`));
      }

      if (code !== 0 && !this.shuttingDown && !this.resizeWorkerRestarting && isCurrentWorker) {
        console.log("[NodeHelper] Restarting resize worker in 1 second...");
        setTimeout(() => {
          this.initializeResizeWorker();
        }, 1000);
      }
    });

    this.resizeWorker.on('error', (error) => {
      console.error("[NodeHelper] Resize worker process error:", error.message);
      this.resizeWorkerReady = false;
      this.resizeWorkerBusy = false;
      this.rejectAllResizeRequests(error);
    });

    console.log(`[NodeHelper] Resize worker process spawned with PID: ${this.resizeWorker.pid}`);
    this.resizeWorkerRestarting = false;
  },

  handleResizeWorkerMessage: function(message) {
    switch (message.type) {
      case 'RESIZE_WORKER_READY':
        console.log("[NodeHelper] ✅ Resize worker ready");
        this.resizeWorkerReady = true;
        break;
      case 'RESIZE_RESULT':
      case 'RESIZE_ERROR':
        this.handleResizeWorkerResponse(message);
        break;
      default:
        console.warn(`[NodeHelper] Unknown resize worker message type: ${message.type}`);
    }
  },

  handleResizeWorkerResponse: function(message) {
    const { requestId } = message;

    if (message.type === 'RESIZE_ERROR' && requestId == null) {
      console.error('[NodeHelper] Fatal resize worker error:', {
        origin: message.origin,
        error: message.error,
        stack: message.stack,
        telemetry: message.telemetry
      });
      return;
    }

    if (!this.resizeRequests.has(requestId)) {
      console.warn(`[NodeHelper] Received resize response for unknown request ID: ${requestId}`);
      return;
    }

    const { resolve, reject, timeout } = this.resizeRequests.get(requestId);
    if (timeout) {
      clearTimeout(timeout);
    }
    this.resizeRequests.delete(requestId);
    this.resizeWorkerBusy = false;

    if (message.type === 'RESIZE_ERROR') {
      const error = new Error(message.error || 'Resize worker failed');
      error.stack = message.stack;
      reject(error);
      return;
    }

    resolve(message);
  },

  rejectAllResizeRequests: function(error) {
    for (const [requestId, request] of this.resizeRequests.entries()) {
      if (request.timeout) {
        clearTimeout(request.timeout);
      }
      request.reject(error);
      this.resizeRequests.delete(requestId);
    }
  },

  isResizeWorkerAlive: function() {
    if (!this.resizeWorker || !this.resizeWorker.pid) {
      return false;
    }

    try {
      process.kill(this.resizeWorker.pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') {
        console.warn(`[NodeHelper] Resize worker PID ${this.resizeWorker.pid} no longer exists`);
        this.resizeWorkerReady = false;
        return false;
      }
      return true;
    }
  },

  sendResizeWorkerMessage: function(message, timeoutMs = DEFAULT_RESIZE_WORKER_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.resizeWorker || !this.resizeWorkerReady || !this.isResizeWorkerAlive()) {
        reject(new Error('Resize worker not available'));
        return;
      }

      if (this.resizeWorkerBusy) {
        reject(new Error('Resize worker busy'));
        return;
      }

      const requestId = ++this.resizeRequestId;
      message.requestId = requestId;
      this.resizeWorkerBusy = true;

      const timeout = setTimeout(() => {
        this.resizeRequests.delete(requestId);
        this.resizeWorkerBusy = false;
        const error = new Error(`Resize worker timeout after ${timeoutMs}ms`);
        error.requestId = requestId;
        reject(error);
        this.restartResizeWorker(`request_timeout:${requestId}`);
      }, timeoutMs);

      this.resizeRequests.set(requestId, {
        resolve,
        reject,
        timeout
      });

      const worker = this.resizeWorker;
      const { imageBuffer, ...metadata } = message;
      writeFrame(worker.stdin, metadata, imageBuffer).catch(error => {
        if (this.resizeWorker !== worker || !this.resizeRequests.has(requestId)) return;
        this.handleResizeWorkerResponse({ type: 'RESIZE_ERROR', requestId, error: error.message, stack: error.stack });
        this.restartResizeWorker('input_write_error');
      });
    });
  },

  waitForResizeWorkerReady: function(timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      if (this.resizeWorkerReady && this.isResizeWorkerAlive()) {
        resolve();
        return;
      }

      const startedAt = Date.now();
      const interval = setInterval(() => {
        if (this.resizeWorkerReady && this.isResizeWorkerAlive()) {
          clearInterval(interval);
          resolve();
          return;
        }

        if (Date.now() - startedAt >= timeoutMs) {
          clearInterval(interval);
          reject(new Error(`Resize worker did not become ready after ${timeoutMs}ms`));
        }
      }, 50);
    });
  },

  restartResizeWorker: function(reason) {
    if (this.shuttingDown || this.resizeWorkerRestarting) {
      return;
    }

    console.warn(`[NodeHelper] Restarting resize worker: ${reason}`);
    this.resizeWorkerReady = false;
    this.resizeWorkerBusy = false;
    this.resizeWorkerRestarting = true;
    this.rejectAllResizeRequests(new Error(`Resize worker restarting: ${reason}`));

    const worker = this.resizeWorker;
    this.resizeWorker = null;

    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const forceKill = setTimeout(() => {
        if (worker.exitCode === null && worker.signalCode === null) {
          console.warn(`[NodeHelper] Force killing resize worker PID ${worker.pid} after SIGTERM grace period`);
          worker.kill('SIGKILL');
        }
      }, 1000);
      worker.once('exit', () => clearTimeout(forceKill));
      try {
        worker.kill('SIGTERM');
      } catch (error) {
        console.warn(`[NodeHelper] Could not terminate resize worker: ${error.message}`);
      }
    }

    setTimeout(() => {
      this.resizeWorkerRestarting = false;
      this.resizeWorkerJobsCompleted = 0;
      this.initializeResizeWorker();
    }, 1000);
  },

  shutdownResizeWorker: function() {
    if (!this.resizeWorker) {
      return;
    }

    console.log("[NodeHelper] Shutting down resize worker...");
    this.resizeWorkerReady = false;
    this.resizeWorkerBusy = false;
    this.rejectAllResizeRequests(new Error('Resize worker shutting down'));

    try {
      this.resizeWorker.send({ type: 'SHUTDOWN' });
    } catch (error) {
      console.warn("[NodeHelper] Could not send shutdown message to resize worker:", error.message);
    }

    setTimeout(() => {
      if (this.resizeWorker && !this.resizeWorker.killed) {
        console.log("[NodeHelper] Force killing resize worker...");
        this.resizeWorker.kill('SIGTERM');
      }
    }, 5000);
  },

  recycleResizeWorkerIfNeeded: function(resizeConfig, telemetry = {}) {
    const workerPid = this.resizeWorker?.pid;
    const workerMemory = workerPid ? readProcStatusMemory(workerPid) : {};
    const rssMB = workerMemory.procVmRssMB || telemetry.memory?.rssMB || null;

    if (this.resizeWorkerJobsCompleted >= resizeConfig.workerMaxJobs) {
      this.restartResizeWorker(`max_jobs:${this.resizeWorkerJobsCompleted}`);
      return;
    }

    if (Number.isFinite(rssMB) && rssMB >= resizeConfig.workerMaxRssMB) {
      this.restartResizeWorker(`max_rss:${rssMB}MB`);
    }
  },

  resizeImageWithSharpWorker: async function(imageBuffer, photo, config) {
    const resizeConfig = getResizeConfig(config);

    if (!this.resizeWorker || !this.isResizeWorkerAlive()) {
      this.initializeResizeWorker();
    }

    if (!this.resizeWorkerReady) {
      await this.waitForResizeWorkerReady(Math.min(2000, resizeConfig.workerTimeoutMs));
    }

    const response = await this.sendResizeWorkerMessage({
      type: 'RESIZE_IMAGE',
      imageBuffer,
      photo: {
        id: photo.id,
        filename: photo.filename,
        mimeType: photo.mimeType,
        mediaMetadata: photo.mediaMetadata
      },
      config: {
        showWidth: config.showWidth,
        showHeight: config.showHeight,
        imageResize: {
          sharpCache: resizeConfig.sharpCache,
          sharpConcurrency: resizeConfig.sharpConcurrency
        }
      }
    }, resizeConfig.workerTimeoutMs);

    const resizedBuffer = normalizeIpcBuffer(response.buffer);
    if (!resizedBuffer) {
      throw new Error('Resize worker returned no image buffer');
    }

    if (photo.mediaMetadata && response.outputWidth && response.outputHeight) {
      photo.mediaMetadata.width = response.outputWidth;
      photo.mediaMetadata.height = response.outputHeight;
    }

    this.resizeWorkerJobsCompleted++;
    this.recycleResizeWorkerIfNeeded(resizeConfig, response.telemetry);

    return {
      buffer: resizedBuffer,
      telemetry: response.telemetry || {},
      outputWidth: response.outputWidth || null,
      outputHeight: response.outputHeight || null
    };
  },

  // ==================== END RESIZE WORKER MANAGEMENT ====================

  // ==================== ANIMATION RULE HELPER FUNCTIONS ====================
  
  /**
   * Check if there are faces detected in the vision results
   */
  hasFaces: function(faces) {
    return faces && faces.length > 0;
  },

  /**
   * Check if a single face or face bounding box is considered "large"
   * Large = takes up more than 15% of the image area
   */
  isLargeFace: function(faces, imageWidth, imageHeight) {
    if (!faces || faces.length === 0) return false;
    
    const imageArea = imageWidth * imageHeight;
    const threshold = imageArea * 0.15; // 15% of image area
    
    let faceArea = 0;
    
    if (faces.length === 1) {
      // Single face
      const face = faces[0];
      faceArea = face.width * face.height;
    } else {
      // Multiple faces - check bounding box area
      const boundingBox = this.getFacesBoundingBox(faces);
      faceArea = boundingBox.width * boundingBox.height;
    }
    
    const result = faceArea > threshold;
    console.debug(`[NodeHelper] isLargeFace: faceArea=${faceArea.toFixed(0)}, threshold=${threshold.toFixed(0)}, result=${result}`);
    return result;
  },

  /**
   * Check if a single face or face bounding box is considered "small"
   * Small = takes up less than 8% of the image area
   */
  isSmallFace: function(faces, imageWidth, imageHeight) {
    if (!faces || faces.length === 0) return false;
    
    const imageArea = imageWidth * imageHeight;
    const threshold = imageArea * 0.08; // 8% of image area
    
    let faceArea = 0;
    
    if (faces.length === 1) {
      // Single face
      const face = faces[0];
      faceArea = face.width * face.height;
    } else {
      // Multiple faces - check bounding box area
      const boundingBox = this.getFacesBoundingBox(faces);
      faceArea = boundingBox.width * boundingBox.height;
    }
    
    const result = faceArea < threshold;
    console.debug(`[NodeHelper] isSmallFace: faceArea=${faceArea.toFixed(0)}, threshold=${threshold.toFixed(0)}, result=${result}`);
    return result;
  },

  /**
   * Check if faces span most of the picture in the same aspect ratio
   * "Most" = bounding box covers >70% of image width OR height (whichever is dominant)
   */
  facesSpanMostOfPicture: function(faces, imageWidth, imageHeight) {
    if (!faces || faces.length < 1) return false;
    
    const boundingBox = this.getFacesBoundingBox(faces);
    const isLandscape = imageWidth > imageHeight;
    
    let result = false;
    if (isLandscape) {
      // For landscape images, check if faces span most of the width
      const widthCoverage = boundingBox.width / imageWidth;
      result = widthCoverage > 0.7; // 70% of width
    } else {
      // For portrait images, check if faces span most of the height
      const heightCoverage = boundingBox.height / imageHeight;
      result = heightCoverage > 0.7; // 70% of height
    }
    
    console.debug(`[NodeHelper] facesSpanMostOfPicture: ${faces.length} faces, coverage=${result ? '>70%' : '<70%'}, result=${result}`);
    return result;
  },

  /**
   * Get bounding box that encompasses all faces
   */
  getFacesBoundingBox: function(faces) {
    if (!faces || faces.length === 0) return null;
    if (faces.length === 1) return faces[0];
    
    let minX = faces[0].x;
    let minY = faces[0].y;
    let maxX = faces[0].x + faces[0].width;
    let maxY = faces[0].y + faces[0].height;
    
    for (let i = 1; i < faces.length; i++) {
      const face = faces[i];
      minX = Math.min(minX, face.x);
      minY = Math.min(minY, face.y);
      maxX = Math.max(maxX, face.x + face.width);
      maxY = Math.max(maxY, face.y + face.height);
    }
    
    return {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY
    };
  },

  /**
   * Check if interesting areas exist but none are close to center
   * "Close to center" = within 30% of image center
   */
  hasInterestingAreasAwayFromCenter: function(interestRegions, imageWidth, imageHeight) {
    if (!interestRegions || interestRegions.length === 0 || !imageWidth || !imageHeight) return false;
    
    const centerX = imageWidth / 2;
    const centerY = imageHeight / 2;
    const proximityThreshold = Math.max(imageWidth, imageHeight) * 0.3; // 30% of larger dimension
    
    // Check if any interesting area is close to center
    const hasNearCenterArea = interestRegions.some(area => {
      const areaX = area.x + area.width / 2;
      const areaY = area.y + area.height / 2;
      const distance = Math.sqrt(Math.pow(areaX - centerX, 2) + Math.pow(areaY - centerY, 2));
      return distance <= proximityThreshold;
    });
    
    const result = !hasNearCenterArea; // Return true if NO areas are near center
    console.debug(`[NodeHelper] hasInterestingAreasAwayFromCenter: areas=${interestRegions.length}, hasNearCenter=${hasNearCenterArea}, result=${result}`);
    return result;
  },

  /**
   * Get the interesting area closest to the image center
   */
  getInterestingAreaClosestToCenter: function(interestRegions, imageWidth, imageHeight) {
    if (!interestRegions || interestRegions.length === 0 || !imageWidth || !imageHeight) return null;
    
    const centerX = imageWidth / 2;
    const centerY = imageHeight / 2;
    
    let closestArea = null;
    let closestDistance = Infinity;
    
    interestRegions.forEach(area => {
      const areaX = area.x + area.width / 2;
      const areaY = area.y + area.height / 2;
      const distance = Math.sqrt(Math.pow(areaX - centerX, 2) + Math.pow(areaY - centerY, 2));
      
      if (distance < closestDistance) {
        closestDistance = distance;
        closestArea = area;
      }
    });
    
    console.debug(`[NodeHelper] getInterestingAreaClosestToCenter: areas=${interestRegions.length}, closestDistance=${closestDistance.toFixed(0)}, result=${!!closestArea}`);
    return closestArea;
  },

  /**
   * Helper function to adjust probabilities based on previous animation for variety
   */
  adjustProbabilitiesForVariety: function(options, previousAnimationType) {
    const VARIETY_BOOST = 0.15; // Amount to boost alternatives
    const REPETITION_PENALTY = 0.3; // Amount to reduce repeated animation
    
    let totalAdjustment = 0;
    let adjustedOptions = {};
    
    // First pass: apply penalties and calculate total adjustment needed
    for (const [type, prob] of Object.entries(options)) {
      if (type === previousAnimationType) {
        // Reduce probability of repeating the same animation
        adjustedOptions[type] = Math.max(0.05, prob - REPETITION_PENALTY); // Minimum 5%
        totalAdjustment += (prob - adjustedOptions[type]);
      } else {
        adjustedOptions[type] = prob;
      }
    }
    
    // Second pass: distribute the adjustment among other options
    const alternativeTypes = Object.keys(adjustedOptions).filter(type => type !== previousAnimationType);
    if (alternativeTypes.length > 0 && totalAdjustment > 0) {
      const boostPerAlternative = totalAdjustment / alternativeTypes.length;
      alternativeTypes.forEach(type => {
        adjustedOptions[type] = Math.min(1.0, adjustedOptions[type] + boostPerAlternative);
      });
    }
    
    // Normalize to ensure probabilities sum to 1.0
    const totalProb = Object.values(adjustedOptions).reduce((sum, prob) => sum + prob, 0);
    if (totalProb > 0) {
      Object.keys(adjustedOptions).forEach(type => {
        adjustedOptions[type] = adjustedOptions[type] / totalProb;
      });
    }
    
    return adjustedOptions;
  },

  /**
   * Helper function to pad a bounding box for smoother animations on small faces
   * Expands the bounding box by a percentage while keeping it within image boundaries
   */
  padBoundingBox: function(focalPoint, imageWidth, imageHeight, paddingPercent = 0.5) {
    const paddingX = focalPoint.width * paddingPercent;
    const paddingY = focalPoint.height * paddingPercent;
    
    const paddedX = Math.max(0, focalPoint.x - paddingX);
    const paddedY = Math.max(0, focalPoint.y - paddingY);
    const paddedWidth = Math.min(imageWidth - paddedX, focalPoint.width + (2 * paddingX));
    const paddedHeight = Math.min(imageHeight - paddedY, focalPoint.height + (2 * paddingY));
    
    console.debug(`[NodeHelper] 📦 Padded bounding box: original=[${focalPoint.x.toFixed(1)}, ${focalPoint.y.toFixed(1)}, ${focalPoint.width.toFixed(1)}, ${focalPoint.height.toFixed(1)}] → padded=[${paddedX.toFixed(1)}, ${paddedY.toFixed(1)}, ${paddedWidth.toFixed(1)}, ${paddedHeight.toFixed(1)}]`);
    
    return {
      ...focalPoint,
      x: paddedX,
      y: paddedY,
      width: paddedWidth,
      height: paddedHeight
    };
  },

  /**
   * Helper function to make weighted random choice based on adjusted probabilities
   */
  makeWeightedChoice: function(options) {
    const rand = Math.random();
    let cumulativeProb = 0;
    
    for (const [type, prob] of Object.entries(options)) {
      cumulativeProb += prob;
      if (rand < cumulativeProb) {
        return type;
      }
    }
    
    // Fallback to first option if something goes wrong
    return Object.keys(options)[0];
  },

  /**
   * Rule-based animation type determination with variety tracking
   * Returns one of: 'static', 'zoom_out', 'zoom_in', 'zoom_out_fast'
   */
  determineAnimationType: function(faces, interestRegions, imageWidth, imageHeight, previousAnimationType = 'static') {
    
    // DEBUG: Log what we have to work with
    console.log("[NodeHelper] 🔍 Animation rule debugging:", {
      facesCount: faces?.length || 0,
      interestRegionsCount: interestRegions?.length || 0,
      imageWidth,
      imageHeight,
      previousAnimation: previousAnimationType
    });
    
    // RULE 1: Multiple faces spanning most of the picture (deterministic - no variety adjustment needed)
    if (this.facesSpanMostOfPicture(faces, imageWidth, imageHeight)) {
      console.debug("[NodeHelper] Rule 1: Multiple faces span most of picture → Static");
      return { type: 'static', reason: 'faces_span_most' };
    }
    
    // RULE 2: Large single face OR large bounding box around multiple faces
    if (this.isLargeFace(faces, imageWidth, imageHeight)) {
      // Original probabilities: zoom_out: 50%, zoom_in: 40%, static: 10%
      const originalOptions = {
        'zoom_out': 0.5,
        'zoom_in': 0.4, 
        'static': 0.1
      };
      
      const adjustedOptions = this.adjustProbabilitiesForVariety(originalOptions, previousAnimationType);
      const chosenType = this.makeWeightedChoice(adjustedOptions);
      
      console.debug(`[NodeHelper] Rule 2: Large face(s) → ${chosenType} (adjusted for variety from ${previousAnimationType})`);
      return { type: chosenType, reason: 'large_face' };
    }
    
    // RULE 3: Small single face OR small bounding box around multiple faces
    if (this.isSmallFace(faces, imageWidth, imageHeight)) {
      // Original probabilities: zoom_out (with padding): 80%, static: 20%
      // Note: Changed from zoom_out_fast to zoom_out with padded bounding box for smoother animation
      const originalOptions = {
        'zoom_out': 0.8,  // Will be combined with padded bounding box
        'static': 0.2
      };
      
      const adjustedOptions = this.adjustProbabilitiesForVariety(originalOptions, previousAnimationType);
      const chosenType = this.makeWeightedChoice(adjustedOptions);
      
      console.debug(`[NodeHelper] Rule 3: Small face(s) → ${chosenType} with padded bounding box (adjusted for variety from ${previousAnimationType})`);
      return { type: chosenType, reason: 'small_face_padded' }; // Special reason to trigger padding
    }
    
    // RULE 4: No faces, but interesting areas away from center (deterministic - no variety adjustment needed)
    if (!this.hasFaces(faces) && this.hasInterestingAreasAwayFromCenter(interestRegions, imageWidth, imageHeight)) {
      console.debug("[NodeHelper] Rule 4: Interesting areas away from center → Static");
      return { type: 'static', reason: 'interesting_away_from_center' };
    }
    
    // RULE 5: No faces, but interesting area close to center
    if (!this.hasFaces(faces)) {
      const centerArea = this.getInterestingAreaClosestToCenter(interestRegions, imageWidth, imageHeight);
      if (centerArea) {
        // Original probabilities: zoom_in: 50%, zoom_out: 50%
        const originalOptions = {
          'zoom_in': 0.5,
          'zoom_out': 0.5
        };
        
        const adjustedOptions = this.adjustProbabilitiesForVariety(originalOptions, previousAnimationType);
        const chosenType = this.makeWeightedChoice(adjustedOptions);
        
        console.debug(`[NodeHelper] Rule 5: Interesting area near center → ${chosenType} (adjusted for variety from ${previousAnimationType})`);
        return { type: chosenType, reason: 'interesting_near_center' };
      }
    }
    
    // RULE 6: Fallback - no other rules matched
    const originalOptions = {
      'zoom_out': 0.6,
      'static': 0.4
    };
    
    const adjustedOptions = this.adjustProbabilitiesForVariety(originalOptions, previousAnimationType);
    const chosenType = this.makeWeightedChoice(adjustedOptions);
    
    console.debug(`[NodeHelper] Rule 6: Fallback → ${chosenType} (adjusted for variety from ${previousAnimationType})`);
    return { type: chosenType, reason: 'fallback_default' };
  },

  /**
   * Choose the best focal point from face detection and interest region results
   * This implements the decision-making logic that was previously in the worker
   */
  chooseFocalPointFromDetections: async function(detectionResults, imageBuffer, filename) {
    const { faces, interestRegions, colorAnalysis, debugImageBuffer } = detectionResults;
    
    console.log(`[NodeHelper] 🎯 Choosing focal point from ${faces.length} faces and ${interestRegions.length} interest regions`);

    // Get image dimensions for animation rule calculations
    // Canvas 3.x auto-applies EXIF orientation, so img.width/height are already correct
    let imageWidth, imageHeight;
    try {
      const img = await loadImage(imageBuffer);
      imageWidth = img.width;
      imageHeight = img.height;
    } catch (error) {
      console.error('[NodeHelper] Failed to get image dimensions:', error);
      imageWidth = 1920; // Default fallback
      imageHeight = 1080;
    }
    
    console.log(`[NodeHelper] 🖼️ Image dimensions: ${imageWidth} x ${imageHeight}`);
    
    // Determine animation type based on faces and interest regions, considering previous animation for variety
    const animationInfo = this.determineAnimationType(faces || [], interestRegions || [], imageWidth, imageHeight, this.previousAnimationType);
    
    // Track this animation type for variety in the next photo
    this.previousAnimationType = animationInfo.type;
    console.log(`[NodeHelper] 🎬 Animation chosen: ${animationInfo.type} (${animationInfo.reason}) - tracked for next photo`);
    
    // Priority 1: Use faces if available - construct all-faces bounding box
    if (faces && faces.length > 0) {
      console.log(`[NodeHelper] 📍 Using face detection (${faces.length} faces found)`);
      
      // Sort faces by confidence for logging
      const sortedFaces = faces.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
      const bestFace = sortedFaces[0];
      
      let focalPoint;
      
      if (faces.length === 1) {
        // Single face - use the face rectangle directly
        focalPoint = {
          x: bestFace.x,
          y: bestFace.y,
          width: bestFace.width,
          height: bestFace.height,
          type: 'face',
          method: 'single_face_detection',
          confidence: bestFace.confidence
        };
        
        console.log(`[NodeHelper] Selected single face: confidence=${bestFace.confidence?.toFixed(3) || 'unknown'}, ` +
                   `rect=[${bestFace.x?.toFixed(3)}, ${bestFace.y?.toFixed(3)}, ${bestFace.width?.toFixed(3)}, ${bestFace.height?.toFixed(3)}]`);
      } else {
        // Multiple faces - create bounding box that contains all faces
        const minX = Math.min(...faces.map(f => f.x));
        const minY = Math.min(...faces.map(f => f.y));
        const maxX = Math.max(...faces.map(f => f.x + f.width));
        const maxY = Math.max(...faces.map(f => f.y + f.height));
        
        focalPoint = {
          x: minX,
          y: minY,
          width: maxX - minX,
          height: maxY - minY,
          type: 'face',
          method: 'multi_face_detection',
          confidence: bestFace.confidence // Use best face confidence
        };
        
        console.log(`[NodeHelper] Created all-faces bounding box for ${faces.length} faces: ` +
                   `rect=[${minX.toFixed(3)}, ${minY.toFixed(3)}, ${(maxX - minX).toFixed(3)}, ${(maxY - minY).toFixed(3)}]`);
      }
      
      // Apply padding for small face scenarios to make zoom animations smoother
      if (animationInfo.reason === 'small_face_padded') {
        focalPoint = this.padBoundingBox(focalPoint, imageWidth, imageHeight, 0.5); // 50% padding
      }
      
      console.log(`[NodeHelper] 🎬 Animation chosen: ${animationInfo.type} (${animationInfo.reason})`);
      
      return {
        focalPoint: focalPoint,
        method: focalPoint.method,
        animationType: animationInfo.type,
        animationReason: animationInfo.reason,
        colorAnalysis: colorAnalysis,
        debugImageBuffer: debugImageBuffer // Binary buffer instead of base64
      };
    }
    
    // Priority 2: Use interest regions if no faces found
    if (interestRegions && interestRegions.length > 0) {
      console.log(`[NodeHelper] 📍 No faces found, using interest detection (${interestRegions.length} regions found)`);
      
      // Use the highest confidence interest region
      const bestInterest = interestRegions[0]; // Already sorted by confidence in worker
      
      console.log(`[NodeHelper] Selected best interest region: confidence=${bestInterest.confidence?.toFixed(3) || 'unknown'}, ` +
                 `rect=[${bestInterest.x?.toFixed(3)}, ${bestInterest.y?.toFixed(3)}, ${bestInterest.width?.toFixed(3)}, ${bestInterest.height?.toFixed(3)}]`);
      
      return {
        focalPoint: {
          x: bestInterest.x,
          y: bestInterest.y,
          width: bestInterest.width,
          height: bestInterest.height,
          type: 'interest',
          method: 'interest_detection',
          confidence: bestInterest.confidence
        },
        method: 'interest_detection',
        animationType: animationInfo.type,
        animationReason: animationInfo.reason,
        colorAnalysis: colorAnalysis,
        debugImageBuffer: debugImageBuffer // Binary buffer instead of base64
      };
    }
    
    // Priority 3: No detections found - use center fallback via createCenterFallback function
    console.log(`[NodeHelper] 📍 No faces or interest regions found, using center fallback`);
    
    const centerFallback = await createCenterFallback(imageBuffer, 'no_detections_found');
    
    return {
      focalPoint: centerFallback.focalPoint,
      method: centerFallback.method,
      animationType: animationInfo.type,
      animationReason: animationInfo.reason,
      colorAnalysis: colorAnalysis,
      debugImageBuffer: debugImageBuffer // Binary buffer instead of base64
    };
  },

  findInterestingRectangle: async function(imageBuffer, filename) {
    console.log(`[NodeHelper] 🎯 Finding focal point for: ${filename || 'unknown'}`);
    
    // First, check if we have cached vision results for this photo
    const photo = this.localPhotoList.find(p => p.filename === filename);
    if (photo && photo._visionResults) {
      console.log(`[NodeHelper] 💾 Found cached vision results for: ${filename}`);
      console.log(`[NodeHelper] 💾 Cache info: faces=${photo._visionResults.faces?.length || 0}, interests=${photo._visionResults.interestRegions?.length || 0}, colors=${photo._visionResults.colorAnalysis?.dominantColors?.length || 0}, error=${photo._visionResults.error}, shouldRetry=${photo._visionResults.shouldRetry}`);
      
      // Check if cached result was an error - if so, retry the analysis
      if (photo._visionResults.error && photo._visionResults.shouldRetry) {
        console.log(`[NodeHelper] 🔄 Cached result was an error with retry flag, attempting analysis again`);
        // Continue to vision processing below
      } else if (photo._visionResults.error && !photo._visionResults.shouldRetry) {
        console.log(`[NodeHelper] ❌ Using cached permanent error result`);
        // Use cached error result (don't retry permanent errors)
        return createStaticVisionFallback(photo._visionResults.errorReason || 'cached_error');
      } else {
        console.log(`[NodeHelper] ✅ Using cached vision detection results - recomputing focal point selection`);
        // Use cached raw detection results but recompute focal point selection
        const cachedDetectionResult = {
          faces: photo._visionResults.faces || [],
          interestRegions: photo._visionResults.interestRegions || [],
          colorAnalysis: photo._visionResults.colorAnalysis || null,
          debugImageBuffer: photo._visionResults.debugImageBuffer // Binary buffer instead of base64
        };
        
        // Recompute focal point decision from cached detections
        const focalPointResult = await this.chooseFocalPointFromDetections(cachedDetectionResult, imageBuffer, filename);
        
        return {
          focalPoint: focalPointResult.focalPoint,
          method: focalPointResult.method,
          colorAnalysis: focalPointResult.colorAnalysis,
          debugImageBuffer: focalPointResult.debugImageBuffer, // Binary buffer instead of base64
          cached: true
        };
      }
    } else {
      console.log(`[NodeHelper] 🆕 No cached vision results found, performing fresh analysis`);
    }
    
    let visionResult = null;
    
    try {
      // Check if face detection is disabled in config (defaults to enabled if not specified)
      const faceDetectionEnabled = this.config?.faceDetection?.enabled !== false;
      console.log(`[NodeHelper] Face detection enabled: ${faceDetectionEnabled}`);
      
      // Use vision worker for complete image processing
      if (this.visionWorkerReady) {
        console.log(`[NodeHelper] Using vision worker for complete image processing...`);
        
        writeCrashBreadcrumb('vision_ipc_send_start', photo || filename, {
          inputBytes: imageBuffer?.length || 0,
          visionWorkerPid: this.visionWorker?.pid || null
        });
        const response = await this.sendVisionWorkerMessage({
          type: 'PROCESS_IMAGE',
          imageBuffer: imageBuffer,
          filename: filename,
          config: {
            faceDetection: { enabled: faceDetectionEnabled },
            debugMode: this.config?.faceDetection?.debugMode || false
          }
        }, this.getVisionTimeoutMs());
        writeCrashBreadcrumb('vision_ipc_response', photo || filename, {
          responseType: response?.type || null,
          visionWorkerPid: this.visionWorker?.pid || null
        });
        
        if (response.type === 'PROCESSING_RESULT') {
          const { result, processingTime } = response;
          
          // Convert debugImageBuffer from Array back to Buffer (IPC serialization workaround)
          if (result.debugImageBuffer && Array.isArray(result.debugImageBuffer)) {
            result.debugImageBuffer = Buffer.from(result.debugImageBuffer);
            console.debug(`[NodeHelper] Converted debug image from Array back to Buffer: ${result.debugImageBuffer.length} bytes`);
          }
          
          // Check if worker returned an error
          if (result.error) {
            console.log(`[NodeHelper] ⚠️ Vision worker returned error: ${result.error}`);
            console.log(`[NodeHelper] Using static fallback instead`);
            
            visionResult = createStaticVisionFallback('worker_error', {
              errorMessage: result.error
            });
            
            // Cache this error result but mark for retry (transient error)
            if (photo) {
              photo._visionResults = {
                // No detection data for error cases
                faces: [],
                interestRegions: [],
                debugImageBuffer: null, // Binary buffer instead of base64
                
                // Error metadata
                error: true,
                shouldRetry: true, // Worker errors might be transient
                errorReason: 'worker_error',
                errorMessage: result.error,
                timestamp: Date.now()
              };
              console.log(`[NodeHelper] 💾 Caching worker error result (will retry): ${result.error}`);
              // Save updated photo list to persist cache
              this.savePhotoListCache();
            }
            
            return visionResult;
          }
          
          console.log(`[NodeHelper] ✅ Vision worker completed in ${processingTime}ms`);
          console.log(`[NodeHelper] Detection results: ${result.faces.length} faces, ${result.interestRegions.length} interest regions`);
          
          // Make focal point decision from the detection results
          visionResult = await this.chooseFocalPointFromDetections(result, imageBuffer, filename);
          console.log(`[NodeHelper] Final focal point decision: method=${visionResult.method}`);
          
          // Cache raw detection results (not the final focal point decision)
          if (photo) {
            photo._visionResults = {
              // Store raw detection data
              faces: result.faces || [],
              interestRegions: result.interestRegions || [],
              colorAnalysis: result.colorAnalysis || null,
              debugImageBuffer: result.debugImageBuffer, // Binary buffer instead of base64
              
              // Metadata
              error: false,
              shouldRetry: false,
              analysisComplete: true,
              timestamp: Date.now(),
              processingTime: processingTime
            };
            console.log(`[NodeHelper] 💾 Caching raw vision detection results: ${result.faces.length} faces, ${result.interestRegions.length} interests, colors: ${result.colorAnalysis?.dominantColors?.length || 0}`);
            // Save updated photo list to persist cache
            this.savePhotoListCache();
          }
          
          return visionResult;
        } else {
          throw new Error(`Unexpected vision worker response: ${response.type}`);
        }
      } else {
        console.warn("[NodeHelper] Vision worker not ready, using static fallback");
        visionResult = createStaticVisionFallback('worker_not_ready');
        
        // Cache this fallback result but mark for retry (worker might come online later)
        if (photo) {
          photo._visionResults = {
            // No detection data for error cases
            faces: [],
            interestRegions: [],
            debugImageBuffer: null, // Binary buffer instead of base64
            
            // Error metadata
            error: true,
            shouldRetry: true, // Worker not ready is transient
            errorReason: 'worker_not_ready',
            timestamp: Date.now()
          };
          console.log(`[NodeHelper] 💾 Caching worker-not-ready result (will retry)`);
          // Save updated photo list to persist cache
          this.savePhotoListCache();
        }
        
        return visionResult;
      }
      
    } catch (error) {
      console.error(`[NodeHelper] ❌ Vision processing failed for ${filename || 'unknown'}:`, error.message);
      console.log(`[NodeHelper] Using static fallback due to vision error`);
      
      // Return static fallback on any error so photo display is not blocked by vision recovery.
      visionResult = createStaticVisionFallback('vision_error_fallback', {
        errorMessage: error.message
      });
      
      // Cache this error result but mark for retry (errors might be transient)
      if (photo) {
        photo._visionResults = {
          // No detection data for error cases
          faces: [],
          interestRegions: [],
          debugImageBuffer: null, // Binary buffer instead of base64
          
          // Error metadata
          error: true,
          shouldRetry: true, // Processing errors might be transient
          errorReason: 'processing_error',
          errorMessage: error.message,
          timestamp: Date.now()
        };
        console.log(`[NodeHelper] 💾 Caching processing error result (will retry): ${error.message}`);
        // Save updated photo list to persist cache
        this.savePhotoListCache();
      }
      
      return visionResult;
    }
  },

  getVisionTimeoutMs: function() {
    const configured = Number(this.config?.faceDetection?.timeoutMs || this.config?.visionTimeoutMs);
    if (Number.isFinite(configured) && configured > 0) {
      return Math.max(500, configured);
    }

    const updateInterval = Number(this.config?.updateInterval);
    if (Number.isFinite(updateInterval) && updateInterval > 0) {
      return Math.max(1000, Math.min(DEFAULT_VISION_TIMEOUT_MS, Math.floor(updateInterval / 3)));
    }

    return DEFAULT_VISION_TIMEOUT_MS;
  },

  logProcessTelemetry: function(context, extra = {}) {
    const memory = formatMemoryUsage(process.memoryUsage());
    const workerPid = this.visionWorker?.pid || null;
    const workerReady = this.visionWorkerReady;
    const pendingVisionRequests = this.visionRequests?.size || 0;
    console.log(`[NodeHelper] 📊 Telemetry ${context}:`, {
      memory,
      workerPid,
      workerReady,
      workerBusy: this.visionWorkerBusy,
      pendingVisionRequests,
      ...extra
    });
  },


  log_debug: function (...args) {
    Log.debug(`[${this.name}] [node_helper]`, ...args);
  },

  log_info: function (...args) {
    Log.info(`[${this.name}] [node_helper]`, ...args);
  },

  log_error: function (...args) {
    Log.error(`[${this.name}] [node_helper]`, ...args);
  },

  log_warn: function (...args) {
    Log.warn(`[${this.name}] [node_helper]`, ...args);
  },

  initializeAfterLoading: async function (config) {
    this.config = config;
    this.debug = config.debug ? config.debug : false;
    if (!this.config.scanInterval) {
      this.config.scanInterval = DEFAULT_SCAN_INTERVAL;
    }
    if (this.config.scanInterval < MINIMUM_SCAN_INTERVAL) {
      this.config.scanInterval = MINIMUM_SCAN_INTERVAL;
    }
    if (this.config.kenBurnsEffect) {
      this.initializeVisionWorker();
    }
    if (getResizeConfig(this.config).backend === 'sharpWorker') {
      this.initializeResizeWorker();
    }
    oneDrivePhotosInstance = new OneDrivePhotos({
      debug: this.debug,
      config: config,
    });
    oneDrivePhotosInstance.on("errorMessage", (message) => {
      this.uiRunner?.stop();
      this.sendSocketNotification("ERROR", message);
    });
    oneDrivePhotosInstance.on("authSuccess", () => {
      this.sendSocketNotification("CLEAR_ERROR");

      // if (!this.moduleSuspended) {
      //   this.uiRunner?.resume();
      // }
    });

    this.albumsFilters = [];
    for (const album of config.albums || []) {
      if (album.hasOwnProperty("source") && album.hasOwnProperty("flags")) {
        this.albumsFilters.push(new RE2(album.source, album.flags + "u"));
      } else {
        this.albumsFilters.push(album);
      }
    }

    this.foldersFilters = [];
    if (config.folders && Array.isArray(config.folders)) {
      for (const folder of config.folders) {
        if (folder.hasOwnProperty("source") && folder.hasOwnProperty("flags")) {
          this.foldersFilters.push(new RE2(folder.source, folder.flags + "u"));
        } else {
          this.foldersFilters.push(folder);
        }
      }
    }

    this.startUIRenderClock();
    await this.tryToIntitialize();
  },

  tryToIntitialize: async function () {
    //set timer, in case if fails to retry in 2 min
    clearTimeout(this.initializeTimer);
    this.initializeTimer = setTimeout(
      () => {
        this.tryToIntitialize();
      },
      2 * 60 * 1000,
    );

    this.log_info("Starting Initialization");
    const cacheResult = await this.loadCache();

    if (cacheResult) {
      this.log_info("Show photos from cache for fast startup");
      this.sendSocketNotification("SCAN_COMPLETE"); // Notify frontend that cache is ready
      this.uiRunner?.skipToNext();
    }

    this.log_info("Initialization complete!");
    clearTimeout(this.initializeTimer);
    this.log_info("Start first scanning.");
    this.startScanning();
  },

  calculateConfigHash: async function () {
    const tokenStr = await this.readFileSafe(cachePath, "MSAL Token");
    if (!tokenStr) {
      return undefined;
    }
    const hash = crypto.createHash("sha256").update(JSON.stringify(this.config) + "\n" + tokenStr)
      .digest("hex");
    return hash;
  },

  /**
   * Loads the cache if it exists and is not expired.
   * If the cache is expired or does not exist, it will skip loading and return false.
   * @returns {Promise<boolean>} true if cache was loaded successfully, false otherwise
   */
  loadCache: async function () {
    const cacheHash = await this.readCacheConfig("CACHE_HASH");
    const configHash = await this.calculateConfigHash();
    if (!cacheHash || cacheHash !== configHash) {
      this.log_info("Config or token has changed. Ignore cache");
      this.log_debug("hash: ", { cacheHash, configHash });
      this.sendSocketNotification("UPDATE_STATUS", "Loading from OneDrive...");
      return false;
    }
    this.log_info("Loading cache data");
    this.sendSocketNotification("UPDATE_STATUS", "Loading from cache");

    //load cached album list - if available
    const cacheAlbumDt = new Date(await this.readCacheConfig("CACHE_ALBUMNS_PATH"));
    const notExpiredCacheAlbum = cacheAlbumDt && (Date.now() - cacheAlbumDt.getTime() < ONE_DAY);
    this.log_debug("notExpiredCacheAlbum", { cacheAlbumDt, notExpiredCacheAlbum });
    if (notExpiredCacheAlbum && fs.existsSync(this.CACHE_ALBUMNS_PATH)) {
      this.log_info("Loading cached albumns list");
      try {
        const data = await readFile(this.CACHE_ALBUMNS_PATH, "utf-8");
        this.selectedAlbums = JSON.parse(data.toString());
        this.log_debug("successfully loaded selectedAlbums");
      } catch (err) {
        this.log_error("unable to load selectedAlbums cache", err);
      }
    }

    //load cached folder list - if available
    const cacheFolderDt = new Date(await this.readCacheConfig("CACHE_FOLDERS_PATH"));
    const notExpiredCacheFolder = cacheFolderDt && (Date.now() - cacheFolderDt.getTime() < ONE_DAY);
    this.log_debug("notExpiredCacheFolder", { cacheFolderDt, notExpiredCacheFolder });
    if (notExpiredCacheFolder && fs.existsSync(this.CACHE_FOLDERS_PATH)) {
      this.log_info("Loading cached folders list");
      try {
        const data = await readFile(this.CACHE_FOLDERS_PATH, "utf-8");
        this.selectedFolders = JSON.parse(data.toString());
        this.log_debug("successfully loaded selectedFolders");
      } catch (err) {
        this.log_error("unable to load selectedFolders cache", err);
      }
    }

    const sharedCacheDt = new Date(await this.readCacheConfig("CACHE_SHARED_ALBUMS_PATH"));
    const notExpiredSharedCache = Date.now() - sharedCacheDt.getTime() < ONE_DAY;
    this.log_debug("notExpiredCacheSharedAlbum", { sharedCacheDt, notExpiredSharedCache });
    if (notExpiredSharedCache && fs.existsSync(this.CACHE_SHARED_ALBUMS_PATH)) {
      this.log_info("Loading cached shared albums list");
      try {
        const cachedSharedAlbums = JSON.parse(await readFile(this.CACHE_SHARED_ALBUMS_PATH, "utf-8"));
        if (!Array.isArray(cachedSharedAlbums)) throw new Error("Invalid shared album cache");
        this.selectedSharedAlbums = cachedSharedAlbums;
        this.log_info("Loaded shared album cache", { count: this.selectedSharedAlbums.length });
      } catch {
        this.log_warn("Unable to load shared album cache; albums will be resolved during scanning.");
      }
    }

    if ((!Array.isArray(this.selectedAlbums) || this.selectedAlbums.length === 0) &&
        (!Array.isArray(this.selectedFolders) || this.selectedFolders.length === 0) &&
        (!Array.isArray(this.selectedSharedAlbums) || this.selectedSharedAlbums.length === 0)) {
      this.log_warn("No valid albums, shared albums, or folders found. Skipping photo loading.");
      return false;
    }

    //load cached list - if available
    const cachePhotoListDt = new Date(await this.readCacheConfig("CACHE_PHOTOLIST_PATH"));
    const notExpiredCachePhotoList = cachePhotoListDt && (Date.now() - cachePhotoListDt.getTime() < ONE_DAY);
    this.log_debug("notExpiredCachePhotoList", { cachePhotoListDt, notExpiredCachePhotoList });
    if (notExpiredCachePhotoList && fs.existsSync(this.CACHE_PHOTOLIST_PATH)) {
      this.log_info("Loading cached list");
      try {
        const data = await readFile(this.CACHE_PHOTOLIST_PATH, "utf-8");
        const cachedPhotoList = JSON.parse(data.toString());
        // check if the cached photo list is empty
        if (Array.isArray(cachedPhotoList) && cachedPhotoList.length > 0) {
          if (this.config.sort === "random") {
            shuffle(cachedPhotoList);
          }
          this.localPhotoList = [...cachedPhotoList].map((photo, index) => {
            photo._indexOfPhotos = index;
            
            // Convert base64 debug images back to binary buffers when loading from cache
            if (photo._visionResults && photo._visionResults.debugImageBase64) {
              photo._visionResults.debugImageBuffer = Buffer.from(photo._visionResults.debugImageBase64, 'base64');
              // Remove the base64 version to save memory
              delete photo._visionResults.debugImageBase64;
              console.debug(`[NodeHelper] Converted cached debug image from base64 to buffer for ${photo.filename}`);
            }
            
            return photo;
          });
          this.log_info("successfully loaded photo list cache of ", this.localPhotoList.length, " photos");
          return true;
        }
      } catch (err) {
        this.log_error("unable to load photo list cache", err);
      }
    }
    return false;
  },

  /** @returns {Promise<microsoftgraph.DriveItem[]>} album */
  getAlbums: async function () {
    try {
      const r = await oneDrivePhotosInstance.getAlbums();
      const configHash = await this.calculateConfigHash();
      if (configHash) {
        await this.saveCacheConfig("CACHE_HASH", configHash);
      }
      return r;
    } catch (err) {
      this.log_error(error_to_string(err));
      throw err;
    }
  },

  /** @returns {Promise<microsoftgraph.DriveItem[]>} folders */
  getFolders: async function () {
    try {
      const r = await oneDrivePhotosInstance.getFolders();
      return r;
    } catch (err) {
      this.log_error(error_to_string(err));
      throw err;
    }
  },

  /** @returns {Promise<microsoftgraph.DriveItem | null>} folder */
  getFolderByPath: async function (folderPath) {
    try {
      const r = await oneDrivePhotosInstance.getFolderByPath(folderPath);
      return r;
    } catch (err) {
      this.log_error(error_to_string(err));
      return null;
    }
  },

  startUIRenderClock: function () {
    console.log("[NodeHelper] 🚀 Switching to request-driven photo processing (no timer)");
    this.uiPhotoIndex = 0;
    // NO TIMER - purely request driven now
  },

  processNextPhotoRequest: async function() {
    const startTime = Date.now();
    console.log(`[NodeHelper] 🔄 Processing photo request... `);
    
    if (!this.localPhotoList || this.localPhotoList.length === 0) {
      console.warn("[NodeHelper] ⚠ No photos available in list");
      this.sendSocketNotification("UPDATE_STATUS", "No photos available...");
      this.sendSocketNotification("NO_PHOTO");
      return;
    }

    const photo = this.localPhotoList[this.uiPhotoIndex];
    console.log(`[NodeHelper] 📸 Processing photo ${this.uiPhotoIndex + 1}/${this.localPhotoList.length}: ${photo.filename}`);

    try {
      const photoSent = await this.prepareShowPhoto({ photoId: photo.id });
      if (!photoSent) {
        console.warn(`[NodeHelper] ⚠ Photo was not sent to frontend, will retry current index on next request: ${photo.filename}`);
        return;
      }

      console.log("[NodeHelper] ✅ Photo processed successfully");
    
      // Advance to next photo for future requests
      this.uiPhotoIndex++;
      if (this.uiPhotoIndex >= this.localPhotoList.length) {
        this.uiPhotoIndex = 0;
        console.log("[NodeHelper] 🔄 Wrapped around to beginning of photo list");
      }
      
      const processingTime = Date.now() - startTime;
      console.log(`[NodeHelper] ✅ Photo processed successfully in ${processingTime}ms`);
      this.photosProcessedSinceTelemetry++;
      if (this.photosProcessedSinceTelemetry >= MEMORY_TELEMETRY_INTERVAL) {
        this.photosProcessedSinceTelemetry = 0;
        this.logProcessTelemetry(`after ${MEMORY_TELEMETRY_INTERVAL} photos`, {
          currentIndex: this.uiPhotoIndex,
          totalPhotos: this.localPhotoList.length
        });
      }
      
    } catch (error) {
      console.error("[NodeHelper] ❌ Error processing photo:", error);
      console.error("[NodeHelper] ❌ Stack trace:", error.stack);
      this.sendSocketNotification("NO_PHOTO");
    }
  },

  startScanning: function () {
    const fn = () => {
      const nextScanDt = new Date(Date.now() + this.config.scanInterval);
      this.scanJob().then(() => {
        this.log_info("Next scan will be at", nextScanDt.toLocaleString());
      });
    };
    // set up interval, then 1 fail won't stop future scans
    this.scanTimer = setInterval(fn, this.config.scanInterval);
    // call for first time
    fn();
  },

  scanJob: async function () {
    this.queue = null;
    await this.getAlbumList();
    await this.getFolderList();
    await this.getSharedAlbumList();
    try {
      if (this.selectedAlbums.length > 0 || this.selectedFolders.length > 0 || this.selectedSharedAlbums.length > 0) {
        await this.getImageList();
        this.savePhotoListCache();
        console.log("Sending SCAN_COMPLETE");
        const configHash = await this.calculateConfigHash();
        if (configHash) await this.saveCacheConfig("CACHE_HASH", configHash);
        this.sendSocketNotification("SCAN_COMPLETE");   // this will tell the front end to ask for a photo if it hasn't already
        return true;
      } else {
        this.localPhotoList = [];
        this.photoRefreshPointer = 0;
        this.savePhotoListCache();
        this.log_warn("There is no album, shared album, or folder to get photos.");
        return false;
      }
    } catch (err) {
      this.log_error(error_to_string(err));
    }
  },

  getAlbumList: async function () {
    this.log_info("Getting album list");
    /**
     * @type {microsoftgraph.DriveItem[]} 
     */
    const albums = this.albumsFilters?.length ? await this.getAlbums() : [];
    /** 
     * @type {microsoftgraph.DriveItem[]} 
     */
    const selectedAlbums = [];
    for (const ta of this.albumsFilters) {
      const matches = albums.filter((a) => {
        if (ta instanceof RE2) {
          this.log_debug(`RE2 match ${ta.source} -> '${a.name}' : ${ta.test(a.name)}`);
          return ta.test(a.name);
        } else {
          return ta === a.name;
        }
      });
      if (matches.length === 0) {
        this.log_warn(`Can't find "${ta instanceof RE2
          ? ta.source
          : ta}" in your album list.`);
      } else {
        for (const match of matches) {
          if (!selectedAlbums.some(a => a.id === match.id)) {
            selectedAlbums.push(match);
          }
        }
      }
    }
    this.log_info("Finish Album scanning. Properly scanned :", selectedAlbums.length);
    this.selectedAlbums = selectedAlbums;
    await this.saveAlbumListCache();

    for (const a of selectedAlbums) {
      const url = await oneDrivePhotosInstance.getAlbumThumbnail(a);
      if (url) {
        const fpath = path.join(this.path, "cache", a.id);
        const file = fs.createWriteStream(fpath);
        const response = await fetch(url);
        await finished(Readable.fromWeb(response.body).pipe(file));
      }
    }
    this.selectedAlbums = selectedAlbums;
  },

  getSharedAlbumList: async function () {
    this.selectedSharedAlbums = [];
    const entries = this.config.sharedAlbums || [];
    if (!Array.isArray(entries)) {
      this.log_warn("sharedAlbums must be an array of { shareUrl, name? } entries.");
      return;
    }
    const startedAt = Date.now();
    let failed = 0;
    let duplicates = 0;
    this.log_info("Getting shared album list", { configuredCount: entries.length });
    for (const [index, entry] of entries.entries()) {
      const resolveStartedAt = Date.now();
      this.log_info(`Resolving shared album #${index + 1}`);
      try {
        const album = await oneDrivePhotosInstance.resolveSharedAlbum(entry);
        if (!this.selectedSharedAlbums.some(a => a.key === album.key)) {
          this.selectedSharedAlbums.push(album);
          this.log_info("Resolved shared album", {
            configIndex: index + 1, name: album.name, albumId: album.id,
            driveId: album.driveId, key: album.key, elapsedMs: Date.now() - resolveStartedAt
          });
        } else {
          duplicates++;
          this.log_debug("Skipping duplicate shared album", { configIndex: index + 1, key: album.key });
        }
      } catch (error) {
        failed++;
        this.log_warn(`Shared album #${index + 1}: ${error.message}`, {
          elapsedMs: Date.now() - resolveStartedAt
        });
      }
    }
    this.log_info("Finish Shared Album scanning", {
      configuredCount: entries.length, selectedCount: this.selectedSharedAlbums.length,
      failedCount: failed, duplicateCount: duplicates, elapsedMs: Date.now() - startedAt
    });
    await this.writeFileSafe(this.CACHE_SHARED_ALBUMS_PATH, JSON.stringify(this.selectedSharedAlbums, null, 4), "Shared album list cache");
    await this.saveCacheConfig("CACHE_SHARED_ALBUMS_PATH", new Date().toISOString());
  },

  getFolderList: async function () {
    // Skip folder scanning if no folders are configured
    if (!this.foldersFilters || this.foldersFilters.length === 0) {
      this.selectedFolders = [];
      return;
    }

    this.log_info("Getting folder list");
    /**
     * @type {microsoftgraph.DriveItem[]} 
     */
    const folders = await this.getFolders();
    /** 
     * @type {microsoftgraph.DriveItem[]} 
     */
    const selectedFolders = [];
    
    for (const tf of this.foldersFilters) {
      // Check if this is a path-based filter (contains '/')
      if (typeof tf === 'string' && tf.includes('/')) {
        // Handle folder path like "Photos/2024"
        const folderItem = await this.getFolderByPath(tf);
        if (folderItem) {
          selectedFolders.push(folderItem);
        } else {
          this.log_warn(`Can't find folder path "${tf}" in your OneDrive.`);
        }
      } else {
        // Handle folder name matching (like album matching)
        const matches = folders.filter((f) => {
          if (tf instanceof RE2) {
            this.log_debug(`RE2 match ${tf.source} -> '${f.name}' : ${tf.test(f.name)}`);
            return tf.test(f.name);
          } else {
            return tf === f.name;
          }
        });
        if (matches.length === 0) {
          this.log_warn(`Can't find "${tf instanceof RE2
            ? tf.source
            : tf}" in your folder list.`);
        } else {
          for (const match of matches) {
            if (!selectedFolders.some(f => f.id === match.id)) {
              selectedFolders.push(match);
            }
          }
        }
      }
    }
    this.log_info("Finish Folder scanning. Properly scanned :", selectedFolders.length);
    this.selectedFolders = selectedFolders;
    await this.saveFolderListCache();
  },

  /** @returns {Promise<microsoftgraph.DriveItem[]>} image */
  getImageList: async function () {
    this.log_info("Getting image list");
    const condition = this.config.condition;
    /**
     * @param {OneDriveMediaItem} photo
     */
    const photoCondition = (photo) => {
      if (!photo.hasOwnProperty("mediaMetadata")) return false;
      const data = photo.mediaMetadata;
      if (!photo.mimeType.startsWith("image/")) return false;
      const ct = moment(data.dateTimeOriginal);
      if (condition.fromDate && moment(condition.fromDate).isAfter(ct)) return false;
      if (condition.toDate && moment(condition.toDate).isBefore(ct)) return false;
      if (condition.minWidth && Number(condition.minWidth) > Number(data.width)) return false;
      if (condition.minHeight && Number(condition.minHeight) > Number(data.height)) return false;
      if (condition.maxWidth && Number(condition.maxWidth) < Number(data.width)) return false;
      if (condition.maxHeight && Number(condition.maxHeight) < Number(data.height)) return false;
      const whr = Number(data.width) / Number(data.height);
      if (condition.minWHRatio && Number(condition.minWHRatio) > whr) return false;
      if (condition.maxWHRatio && Number(condition.maxWHRatio) < whr) return false;
      return true;
    };
    /** @type {OneDriveMediaItem[]} */
    const photos = [];
    try {
      for (const album of this.selectedAlbums) {
        this.log_info(`Prepare to get photo list from '${album.name}'`);
        const list = await oneDrivePhotosInstance.getImageFromAlbum(album.id, photoCondition);
        list.forEach((i) => {
          i._albumTitle = album.name;
        });
        this.log_info(`Got ${list.length} photo(s) from '${album.name}'`);
        photos.push(...list);
      }

      for (const album of this.selectedSharedAlbums || []) {
        const startedAt = Date.now();
        const context = { name: album.name, albumId: album.id, driveId: album.driveId, key: album.key };
        this.log_info(`Prepare to get photo list from shared album '${album.name}'`, context);
        try {
          const list = await oneDrivePhotosInstance.getImageFromSharedAlbum(album, photoCondition);
          photos.push(...list);
          this.log_info(`Got ${list.length} photo(s) from shared album '${album.name}'`, {
            ...context, photoCount: list.length, elapsedMs: Date.now() - startedAt
          });
        } catch (error) {
          this.log_warn(`Unable to load shared album '${album.name}'; continuing with other sources.`, {
            ...context, statusCode: error?.statusCode || null, errorCode: error?.code || null,
            elapsedMs: Date.now() - startedAt
          });
        }
      }

      // Process folders
      for (const folder of this.selectedFolders) {
        this.log_info(`Prepare to get photo list from folder '${folder.name}'`);
        const list = await oneDrivePhotosInstance.getImageFromFolder(folder.id, photoCondition);
        list.forEach((i) => {
          i._folderTitle = folder.name;
          i._folderId = folder.id;
        });
        this.log_info(`Got ${list.length} photo(s) from folder '${folder.name}'`);
        photos.push(...list);
      }

      if (photos.length > 0) {
        if (this.config.sort === "new" || this.config.sort === "old") {
          photos.sort((a, b) => {
            const at = moment(a.mediaMetadata.dateTimeOriginal);
            const bt = moment(b.mediaMetadata.dateTimeOriginal);
            if (at.isBefore(bt) && this.config.sort === "new") return 1;
            if (at.isAfter(bt) && this.config.sort === "old") return 1;
            return -1;
          });
        } else {
          shuffle(photos);
        }
        this.log_info(`Total indexed photos: ${photos.length}`);
        this.localPhotoList = [...photos].map((photo, index) => {
          photo._indexOfPhotos = index;
          return photo;
        });
        if (this.photoRefreshPointer >= this.localPhotoList.length) {
          this.photoRefreshPointer = 0;
        }
      } else {
        this.localPhotoList = [];
        this.photoRefreshPointer = 0;
        this.log_warn("photos.length is 0");
      }
    } catch (err) {
      this.log_error(error_to_string(err));
      throw err;
    }
  },

  prepareShowPhoto: async function ({ photoId }) {
    logMemoryUsage(`prepareShowPhoto start for ${photoId}`);

    const photo = this.localPhotoList.find((p) => p.id === photoId);
    if (!photo) {
      this.log_error(`Photo with id ${photoId} not found in local list`);
      this.sendSocketNotification("NO_PHOTO");
      return false;
    }
    this.log_info("Loading to UI:", { id: photoId, filename: photo.filename });
    const pipelineTelemetry = createPhotoPipelineTelemetry(photo, this.config);
    pipelineTelemetry.mark('start', {
      cachedVision: !!photo._visionResults,
      cachedVisionError: !!photo._visionResults?.error,
      cachedVisionShouldRetry: !!photo._visionResults?.shouldRetry
    });

    if (photo?.baseUrlExpireDateTime) {
      const expireDt = new Date(photo.baseUrlExpireDateTime);
      if (!isNaN(+expireDt) && expireDt.getTime() < Date.now()) {
        this.log_info(`Image ${photo.filename} url expired ${photo.baseUrlExpireDateTime}, refreshing...`);
        const p = await oneDrivePhotosInstance.refreshItem(photo);
        photo.baseUrl = p.baseUrl;
        photo.baseUrlExpireDateTime = p.baseUrlExpireDateTime;
        this.log_info(`Image ${photo.filename} url refreshed new baseUrlExpireDateTime: ${photo.baseUrlExpireDateTime}`);
        pipelineTelemetry.mark('url_refreshed', {
          baseUrlExpireDateTime: photo.baseUrlExpireDateTime
        });
      }
    }

    // Do reverse geocoding if location exists but doesn't have city/state/country yet
    if (photo.mediaMetadata?.location && 
        photo.mediaMetadata.location.latitude && 
        photo.mediaMetadata.location.longitude &&
        !photo.mediaMetadata.location.city && 
        !photo.mediaMetadata.location.state && 
        !photo.mediaMetadata.location.country) {
      
      this.log_debug(`Reverse geocoding location for ${photo.filename}`);
      try {
        const locationInfo = await reverseGeocode(
          photo.mediaMetadata.location.latitude, 
          photo.mediaMetadata.location.longitude
        );
        if (locationInfo.city || locationInfo.state || locationInfo.country) {
          photo.mediaMetadata.location.city = locationInfo.city;
          photo.mediaMetadata.location.state = locationInfo.state;
          photo.mediaMetadata.location.country = locationInfo.country;
          this.log_debug(`Geocoded location: ${[locationInfo.city, locationInfo.state, locationInfo.country].filter(Boolean).join(', ')}`);
        }
      } catch (error) {
        this.log_debug('Failed to reverse geocode location:', error);
      }
    }

    let buffer = null;
    let mimeTypeToSend = photo.mimeType === "image/heic" ? "image/jpeg" : photo.mimeType;
    let oneDriveThumbnailSucceeded = false;
    let oneDriveThumbnailFailed = false;
    let displayMode = 'normal';
    let skipVisionForStaticFallback = false;
    try {
      const resizeConfig = getResizeConfig(this.config);
      const thumbnailSize = getOneDriveThumbnailSize(this.config);

      if (resizeConfig.backend === 'onedriveThumbnail' && thumbnailSize) {
        try {
          console.log(`[NodeHelper] 🖼️ Requesting OneDrive thumbnail ${thumbnailSize} for ${photo.filename}`);
          writeCrashBreadcrumb('onedrive_thumbnail_start', photo, { thumbnailSize });
          pipelineTelemetry.mark('onedrive_thumbnail_start', { thumbnailSize });

          const thumbnail = await oneDrivePhotosInstance.getItemThumbnail(photo, thumbnailSize);
          writeCrashBreadcrumb('onedrive_thumbnail_url', photo, {
            thumbnailSize,
            thumbnailWidth: thumbnail.width || null,
            thumbnailHeight: thumbnail.height || null,
            thumbnailSource: thumbnail.source || null
          });

          if (thumbnail.buffer) {
            buffer = Buffer.from(thumbnail.buffer);
            mimeTypeToSend = thumbnail.mimeType || 'image/jpeg';
          } else if (thumbnail.url) {
            const buf = await fetchToUint8Array(thumbnail.url);
            buffer = Buffer.from(buf);
            mimeTypeToSend = 'image/jpeg';
          } else {
            throw new Error('OneDrive thumbnail response had no URL or image buffer');
          }
          oneDriveThumbnailSucceeded = true;

          if (photo.mediaMetadata) {
            if (thumbnail.width) photo.mediaMetadata.width = thumbnail.width;
            if (thumbnail.height) photo.mediaMetadata.height = thumbnail.height;
          }

          writeCrashBreadcrumb('onedrive_thumbnail_fetched', photo, {
            thumbnailSize,
            outputBytes: buffer.length,
            outputWidth: thumbnail.width || null,
            outputHeight: thumbnail.height || null,
            thumbnailSource: thumbnail.source || null,
            mimeType: mimeTypeToSend
          });
          pipelineTelemetry.mark('onedrive_thumbnail_fetched', {
            thumbnailSize,
            bufferBytes: buffer.length,
            outputWidth: thumbnail.width || null,
            outputHeight: thumbnail.height || null,
            thumbnailSource: thumbnail.source || null,
            mimeType: mimeTypeToSend
          });
        } catch (thumbnailError) {
          oneDriveThumbnailFailed = true;
          console.warn(`[NodeHelper] ⚠️ Failed to fetch OneDrive thumbnail for ${photo.filename}, falling back to full image:`, thumbnailError.message);
          writeCrashBreadcrumb('onedrive_thumbnail_failed', photo, {
            thumbnailSize,
            errorMessage: thumbnailError.message
          });
          pipelineTelemetry.mark('onedrive_thumbnail_failed', {
            thumbnailSize,
            errorMessage: thumbnailError.message
          });
        }
      }

      if (!buffer) {
        switch (photo.mimeType) {
          case "image/heic": {
            writeCrashBreadcrumb('heic_convert_start', photo);
            buffer = await convertHEIC({ id: photo.id, filename: photo.filename, url: photo.baseUrl });
            writeCrashBreadcrumb('heic_convert_done', photo, {
              outputBytes: buffer?.length || 0
            });
            pipelineTelemetry.mark('heic_converted', {
              bufferBytes: buffer?.length || 0
            });
            break;
          }
          default: {
            writeCrashBreadcrumb('fetch_start', photo);
            const buf = await fetchToUint8Array(photo.baseUrl);
            buffer = Buffer.from(buf);
            writeCrashBreadcrumb('fetch_done', photo, {
              outputBytes: buffer?.length || 0
            });
            pipelineTelemetry.mark('fetched', {
              bufferBytes: buffer?.length || 0
            });
            break;
          }
        }
      }

      // Carefully resize image based on showWidth/showHeight config (preserving format exactly)
      if (buffer && (this.config.showWidth || this.config.showHeight) && !oneDriveThumbnailSucceeded) {
        const localResizeConfig = oneDriveThumbnailFailed
          ? getSharpFallbackResizeConfig(this.config)
          : this.config;
        const resizeConfig = getResizeConfig(localResizeConfig);
        console.log(`[NodeHelper] 📏 Resizing ${photo.filename} from full resolution to fit ${this.config.showWidth}x${this.config.showHeight} using ${resizeConfig.backend}`);
        logMemoryUsage(`before resizing ${photo.filename}`);
        try {
          const beforeResizeBytes = buffer.length;
          writeCrashBreadcrumb('resize_start', photo, {
            inputBytes: beforeResizeBytes,
            resizeBackend: resizeConfig.backend
          });
          const resizeResult = resizeConfig.backend === 'sharpWorker'
            ? await this.resizeImageWithSharpWorker(buffer, photo, localResizeConfig)
            : { buffer: await resizeImageCarefully(buffer, photo, localResizeConfig) };
          const resizedBuffer = resizeResult.buffer;
          writeCrashBreadcrumb('resize_done', photo, {
            outputBytes: resizedBuffer?.length || 0,
            resizeBackend: resizeConfig.backend,
            workerPid: resizeResult.telemetry?.pid || null
          });
          buffer = resizedBuffer;
          console.log(`[NodeHelper] ✅ Image resized to ${buffer.length} bytes`);
          logMemoryUsage(`after resizing ${photo.filename}`);
          pipelineTelemetry.mark('resized', {
            beforeResizeBytes,
            afterResizeBytes: buffer.length,
            outputWidth: photo.mediaMetadata?.width || null,
            outputHeight: photo.mediaMetadata?.height || null,
            resizeBackend: resizeConfig.backend,
            resizeWorker: resizeResult.telemetry || null
          });
        } catch (resizeError) {
          console.warn(`[NodeHelper] ⚠️ Failed to resize image, using original:`, resizeError.message);
          if (resizeConfig.backend === 'sharpWorker') {
            displayMode = 'originalStatic';
            skipVisionForStaticFallback = true;
            console.warn(`[NodeHelper] ⚠️ Sharp worker fallback for ${photo.filename}: original-size static image, vision skipped`);
            writeCrashBreadcrumb('resize_worker_fallback_original_static', photo, {
              errorMessage: resizeError.message,
              bufferBytes: buffer?.length || 0
            });
          }
          pipelineTelemetry.mark('resize_failed', {
            errorMessage: resizeError.message,
            bufferBytes: buffer?.length || 0,
            resizeBackend: resizeConfig.backend,
            displayMode
          });
          // Continue with original buffer if resize fails
        }
      } else if (oneDriveThumbnailSucceeded) {
        pipelineTelemetry.mark('resize_bypassed_by_onedrive_thumbnail', {
          bufferBytes: buffer?.length || 0,
          showWidth: this.config.showWidth || null,
          showHeight: this.config.showHeight || null,
          resizeBackend: resizeConfig.backend
        });
      } else {
        pipelineTelemetry.mark('resize_skipped', {
          bufferBytes: buffer?.length || 0,
          showWidth: this.config.showWidth || null,
          showHeight: this.config.showHeight || null
        });
      }

      const album = this.selectedAlbums.find((a) => a.id === photo._albumId);
      const folder = this.selectedFolders.find((f) => f.id === photo._folderId);
      
      // Determine the album, shared album, or folder for display
      const sharedAlbum = (this.selectedSharedAlbums || []).find(a => a.key === photo._sharedAlbumKey);
      const source = sharedAlbum || album || folder;

      // Skip base64 encoding - send raw buffer to frontend
      // const base64 = buffer.toString("base64");
      // const dataUrl = `data:${photo.mimeType === "image/heic" ? "image/jpeg" : photo.mimeType};base64,${base64}`;

      // Find interesting rectangle for Ken Burns effect (handles faces, interest detection, fallbacks)
      let interestingRectangleResult = null;
      if (this.config.kenBurnsEffect !== false && photo.filename && !skipVisionForStaticFallback) {
        logMemoryUsage(`before vision processing ${photo.filename}`);
        writeCrashBreadcrumb('vision_start', photo, { inputBytes: buffer?.length || 0 });
        interestingRectangleResult = await this.findInterestingRectangle(buffer, photo.filename);
        writeCrashBreadcrumb('vision_done', photo, {
          method: interestingRectangleResult?.method || 'none',
          visionFallback: !!interestingRectangleResult?.visionFallback
        });
        logMemoryUsage(`after vision processing ${photo.filename}`);
        pipelineTelemetry.mark('vision_complete', {
          method: interestingRectangleResult?.method || 'none',
          visionFallback: !!interestingRectangleResult?.visionFallback,
          debugImageBufferBytes: interestingRectangleResult?.debugImageBuffer?.length || 0
        });
        if (interestingRectangleResult?.visionFallback) {
          console.warn(`[NodeHelper] Vision fallback for ${photo.filename}: ${interestingRectangleResult.method}`);
        }
        
        // Debug image is now created by vision worker as binary buffer (if debugMode enabled)
        if (this.config?.faceDetection?.debugMode && interestingRectangleResult?.debugImageBuffer) {
          // Store the binary buffer for frontend to convert to blob URL
          console.log(`[NodeHelper] Debug image received from vision worker for ${photo.filename} (${interestingRectangleResult.debugImageBuffer.length} bytes)`);
          this.log_debug(`Debug image received for ${photo.filename} (binary buffer)`);
        }
      } else {
        pipelineTelemetry.mark('vision_skipped', {
          kenBurnsEffect: this.config.kenBurnsEffect,
          hasFilename: !!photo.filename,
          skipVisionForStaticFallback
        });
      }

      console.log(`[NodeHelper] 📤 Sending photo to frontend: ${photo.filename} (${buffer.length} bytes, ${mimeTypeToSend})`);
      console.debug(`[NodeHelper] Photo payload debug:`, {
        hasPhotoBuffer: !!buffer,
        photoBufferSize: buffer.length,
        hasInterestingRectangleResult: !!interestingRectangleResult,
        hasDebugImageBuffer: !!interestingRectangleResult?.debugImageBuffer,
        debugImageBufferSize: interestingRectangleResult?.debugImageBuffer?.length || 0,
        interestingRectangleMethod: interestingRectangleResult?.method || 'none'
      });
      
      this.log_debug("Image send to UI:", { id: photo.id, filename: photo.filename, index: photo._indexOfPhotos });
      this.sendSocketNotification("RENDER_PHOTO", { 
        photoBuffer: buffer, // Send raw binary buffer instead of base64
        mimeType: mimeTypeToSend, // Store mime type separately
        photo, 
        album: source, 
        info: null, 
        errorMessage: null,
        displayMode,
        interestingRectangleResult // Include face detection results
      });
      pipelineTelemetry.mark('sent_to_frontend', {
        photoBufferBytes: buffer?.length || 0,
        mimeTypeSent: mimeTypeToSend,
        displayMode
      });

      // EXPLICITLY NULL LARGE OBJECTS
      buffer = null;
      if (interestingRectangleResult?.markedImageBuffer) {
        interestingRectangleResult.markedImageBuffer = null;
      }
      
      logMemoryUsage(`prepareShowPhoto complete for ${photo.filename}`);
      pipelineTelemetry.flush('ok');
      return true;
      
    } catch (err) {
      pipelineTelemetry.mark('error', {
        errorName: err?.name || null,
        errorMessage: err?.message || String(err)
      });
      pipelineTelemetry.flush('error');
      this.sendSocketNotification("NO_PHOTO");  // prime the pump for the UX asking again
      if (err instanceof FetchHTTPError) {
        // silently skip the error
        return false;
      }
      this.log_error("Image loading fails:", photo.id, photo.filename, photo.baseUrl);
      if (err) {
        this.log_error("error", err?.message, err?.name);
        this.log_error(err?.stack || err);
      }
      return false;

    }

  },

  stop: function () {
    this.log_info("Stopping module helper");
    clearInterval(this.scanTimer);
    
    // Shutdown vision worker process
    this.shutdownVisionWorker();
    this.shutdownResizeWorker();
  },

  savePhotoListCache: function () {
    (async () => {
      // Create a copy of localPhotoList with debug image buffers converted to base64 for serialization
      const serializablePhotoList = this.localPhotoList.map(photo => {
        if (photo._visionResults && photo._visionResults.debugImageBuffer) {
          // Convert binary debug image buffer to base64 for JSON serialization
          const debugImageBase64 = photo._visionResults.debugImageBuffer.toString('base64');
          const { debugImageBuffer, ...visionResultsWithoutBuffer } = photo._visionResults;
          return {
            ...photo,
            _visionResults: {
              ...visionResultsWithoutBuffer,
              debugImageBase64: debugImageBase64 // Store as base64 in cache
            }
          };
        }
        return photo;
      });
      
      await this.writeFileSafe(this.CACHE_PHOTOLIST_PATH, JSON.stringify(serializablePhotoList, null, 4), "Photo list cache");
      await this.saveCacheConfig("CACHE_PHOTOLIST_PATH", new Date().toISOString());
    })();
  },

  saveAlbumListCache: function () {
    (async () => {
      await this.writeFileSafe(this.CACHE_ALBUMNS_PATH, JSON.stringify(this.selectedAlbums, null, 4), "Album list cache");
      await this.saveCacheConfig("CACHE_ALBUMNS_PATH", new Date().toISOString());
    })();
  },

  saveFolderListCache: function () {
    (async () => {
      await this.writeFileSafe(this.CACHE_FOLDERS_PATH, JSON.stringify(this.selectedFolders, null, 4), "Folder list cache");
      await this.saveCacheConfig("CACHE_FOLDERS_PATH", new Date().toISOString());
    })();
  },

  readFileSafe: async function (filePath, fileDescription) {
    if (!fs.existsSync(filePath)) {
      this.log_warn(`${fileDescription} does not exist: ${filePath}`);
      return null;
    }
    try {
      const data = await readFile(filePath, "utf-8");
      return data.toString();
    } catch (err) {
      this.log_error(`unable to read ${fileDescription}: ${filePath}`);
      this.log_error(error_to_string(err));
    }
    return null;
  },

  writeFileSafe: async function (filePath, data, fileDescription) {
    try {
      const dirname = path.dirname(filePath);
      if (!fs.existsSync(dirname)) {
        await mkdir(dirname, { recursive: true });
      }
      await writeFile(filePath, data);
      this.log_debug(fileDescription + " saved");
    } catch (err) {
      this.log_error(`unable to write ${fileDescription}: ${filePath}`);
      this.log_error(error_to_string(err));
    }
  },

  readCacheConfig: async function (key) {
    try {
      let config = {};
      if (fs.existsSync(this.CACHE_CONFIG)) {
        const configStr = await this.readFileSafe(this.CACHE_CONFIG, "Cache Config");
        config = JSON.parse(configStr || null);
      }
      if (Object(config).hasOwnProperty(key)) {
        return config[key];
      } else {
        return undefined;
      }
    } catch (err) {
      this.log_error("unable to read Cache Config");
      this.log_error(error_to_string(err));
    }
  },

  saveCacheConfig: async function (key, value) {
    try {
      let config = {};
      // What if the config file is crashed?
      try {
        if (fs.existsSync(this.CACHE_CONFIG)) {
          const configStr = await this.readFileSafe(this.CACHE_CONFIG, "Cache config JSON");
          config = JSON.parse(configStr || null) || {};
        }
      } catch (err) {
        this.log_error("unable to read Cache Config");
        this.log_error(error_to_string(err));
      }
      config[key] = value;
      await this.writeFileSafe(this.CACHE_CONFIG, JSON.stringify(config, null, 4), "Cache config JSON");
      this.log_debug(`Cache config ${key} saved`);
    } catch (err) {
      this.log_error("unable to write Cache Config");
      this.log_error(error_to_string(err));
    }
  },
};

module.exports = NodeHelper.create(nodeHelperObject);
