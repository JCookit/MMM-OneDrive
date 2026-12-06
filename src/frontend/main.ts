import { AutoInfoPositionFunction, Config, ConfigTransformed } from "../types/config";
import type MomentLib from "moment";
import type { OneDriveMediaItem } from "../../types/type";
import type { DriveItem } from "@microsoft/microsoft-graph-types";

/**
 * Global or injected variable declarations
 * moment.js is lazy loaded so not available when script is loaded.
 */
declare const moment: typeof MomentLib;

// TypeScript interface extension for HTMLElement to store animation reference
declare global {
  interface HTMLElement {
    kenBurnsAnimation?: Animation;
  }
}

Module.register<Config>("MMM-OneDrive", {
  defaults: {
    albums: [],
    sharedAlbums: [],
    updateInterval: 1000 * 30, // minimum 10 seconds.
    sort: "new", // "old", "random"
    condition: {
      fromDate: null, // Or "2018-03", RFC ... format available
      toDate: null, // Or "2019-12-25",
      minWidth: null, // Or 400
      maxWidth: null, // Or 8000
      minHeight: null, // Or 400
      maxHeight: null, // Or 8000
      minWHRatio: null,
      maxWHRatio: null,
      // WHRatio = Width/Height ratio ( ==1 : Squared Photo,   < 1 : Portraited Photo, > 1 : Landscaped Photo)
    },
    showWidth: 1080, // These values will be used for quality of downloaded photos to show. real size to show in your MagicMirror region is recommended.
    showHeight: 1920,
    imageResize: {
      backend: "sharp", // "sharp", "sharpWorker", "canvas", or "onedriveThumbnail".
      sharpCache: false,
      sharpConcurrency: 1,
      workerTimeoutMs: 15000,
      workerMaxJobs: 100,
      workerMaxRssMB: 750,
    },
    timeFormat: "YYYY/MM/DD HH:mm",
    autoInfoPosition: false,
    forceAuthInteractive: false,
    allowInteractiveBrowserAuth: false,
    leftMargin: null, // e.g. "25vw" or "400px" - leaves space for left sidebar modules
    kenBurnsEffect: true, // Enable Ken Burns crop-and-zoom effect by default
    kenBurnsCenterStart: true, // NEW: Start with focal point centered, then pan to natural position
    debugAlwaysStaticImage: false, // Debug-only: keep backend vision enabled but suppress frontend pan/zoom transforms
    debugDomTelemetry: false, // Debug-only: emit verbose DOM mutation telemetry
    faceDetection: {
      enabled: true, // Enable face detection for Ken Burns focal points
      minFaceSize: 50, // Minimum face size in pixels
      maxFaceSize: 300, // Maximum face size in pixels  
      confidenceThreshold: 0.5, // Detection confidence threshold (0-1)
      debugMode: false, // Show detection bounding rectangles on images
    },
  },
  requiresVersion: "2.24.0",

  suspended: false,

  getScripts() {
    return ["moment.js"];
  },
  getStyles: function () {
    return ["MMM-OneDrive.css"];
  },

  start: function () {
    this.firstScan = true;
    if (this.config.updateInterval < 1000 * 10) this.config.updateInterval = 1000 * 10;
    this.config.condition = Object.assign({}, this.defaults.condition, this.config.condition);

    const config: ConfigTransformed = { ...this.config };
    for (let i = 0; i < this.config.albums.length; i++) {
      const album = this.config.albums[i];
      if (album instanceof RegExp) {
        config.albums[i] = {
          source: album.source,
          flags: album.flags,
        };
      }
    }

    // Initialize photo caching system
    this.photoCache = null; // Will store: { photo, photoBuffer, mimeType, album, interestingRectangleResult }
    this.displayTimer = null;
    this.noPhotoRetryTimer = null;
    this.noPhotoRetryCount = 0;
    this.processingRequested = false;
    this.renderGeneration = 0;
    this.currentBlobUrl = null; // For blob URL cleanup
    this.currentDebugBlobUrl = null; // For debug image blob URL cleanup
    this.blobDiagnostics = {
      mainCreated: 0,
      mainRevoked: 0,
      debugCreated: 0,
      debugRevoked: 0,
      displays: 0,
      imageLoad: 0,
      imageError: 0,
    };

    console.log("[MMM-OneDrive] Frontend initialized with caching system and blob URL management");
    this.sendSocketNotification("INIT", config);
    this.dynamicPosition = 0;
    
    // Immediately request first photo to start the pipeline
    this.requestNextPhoto();
  },

  /**
   * Extract text-friendly colors from vision analysis results
   * Only brightens colors if they are too dark for good text readability
   * @param dominantColors - Array of dominant colors from vision analysis
   * @param count - Number of text colors to return (default: 2)
   * @returns Array of text-friendly colors for UI elements
   */
  getTextFriendlyColors: function(dominantColors: any[], count: number = 2): any[] {
    if (!dominantColors || dominantColors.length === 0) {
      return [];
    }
    
    const BRIGHTNESS_THRESHOLD = 0.45; // Only brighten if below 45% brightness
    const BRIGHTENING_FACTOR = 0.5;   // Conservative 50% brightening
    
    return dominantColors.slice(0, count).map((color: any, index: number) => {
      const brightness = color.hsv?.v || 0;
      let finalRgb = [...(color.rgb || [255, 255, 255])];
      let wasBrightened = false;
      
      // Only brighten if the color is too dark for text readability
      if (brightness < BRIGHTNESS_THRESHOLD) {
        const [r, g, b] = finalRgb;
        
        // Conservative brightening - move toward white by the brightening factor
        finalRgb = [
          Math.min(255, Math.round(r + (255 - r) * BRIGHTENING_FACTOR)),
          Math.min(255, Math.round(g + (255 - g) * BRIGHTENING_FACTOR)),
          Math.min(255, Math.round(b + (255 - b) * BRIGHTENING_FACTOR))
        ];
        
        wasBrightened = true;
      }
      
      const finalHex = `#${finalRgb.map(c => c.toString(16).padStart(2, '0')).join('')}`;
      const finalBrightness = (finalRgb[0] + finalRgb[1] + finalRgb[2]) / (3 * 255);
      
      return {
        ...color,
        rgb: finalRgb,
        hexColor: finalHex,
        brightness: finalBrightness,
        wasBrightened,
        originalRgb: color.rgb,
        originalHex: color.hexColor,
        textRole: index === 0 ? 'date' : 'location', // First for date, second for location
      };
    });
  },

  /**
   * Find the most vibrant non-grey/white/brown color for UI theming
   * @param dominantColors - Array of dominant colors from vision analysis
   * @returns Object with vibrant color info or null if none found
   */
  getMostVibrantColor: function(dominantColors: any[]): any {
    if (!dominantColors || dominantColors.length === 0) {
      return null;
    }

    // Helper function to check if a color is "boring" (grey, white, brown)
    const isBoringColor = (color: any) => {
      const { h, s, v } = color.hsv || { h: 0, s: 0, v: 0 };
      
      // Very low saturation = grey/white (regardless of hue)
      if (s < 0.2) return true;
      
      // Very high brightness + low saturation = white-ish
      if (v > 0.9 && s < 0.3) return true;
      
      // Brown-ish colors (hue between 20-60 degrees with low saturation)
      if (h >= 20 && h <= 60 && s < 0.3) return true;
      
      return false;
    };

    // Find vibrant colors, sorted by vibrancy score
    const vibrantColors = dominantColors
      .filter(color => !isBoringColor(color))
      .map(color => ({
        ...color,
        vibrancyScore: (color.hsv?.s || 0) * (color.hsv?.v || 0) * (color.unifiedScore || 0) // Saturation × Brightness × Importance
      }))
      .sort((a, b) => b.vibrancyScore - a.vibrancyScore);

    return vibrantColors.length > 0 ? vibrantColors[0] : null;
  },

  /**
   * Apply default or themed styling to photo info elements
   * @param info - Info container element
   * @param photoTime - Time element  
   * @param photoLocation - Location element
   * @param vibrantColor - Optional vibrant color for theming
   */
  applyPhotoInfoStyling: function(info: HTMLElement, photoTime: HTMLElement, photoLocation: HTMLElement, vibrantColor?: any): void {
    if (vibrantColor) {
      // Use vibrant color theming
      const themeColor = vibrantColor.hexColor;
      
      // Create a darker version for background (darken RGB values, keep high opacity)
      const rgb = vibrantColor.rgb || [100, 100, 100];
      const darkenedRgb = rgb.map(channel => Math.max(0, Math.round(channel * 0.5))); // Darken to 30% of original
      const darkBackground = `rgba(${darkenedRgb[0]}, ${darkenedRgb[1]}, ${darkenedRgb[2]}, 0.8)`; // High opacity
      
      // Apply themed styling
      info.style.borderLeft = `4px solid ${themeColor}`;
      info.style.backgroundColor = darkBackground;
      
      console.debug(`[MMM-OneDrive] Applied vibrant theming: ${themeColor} with darkened background`);
    } else {
      // Fallback: white border with dark background
      info.style.borderLeft = '4px solid white';
      info.style.backgroundColor = 'rgba(0, 0, 0, 0.8)';
      
      console.debug("[MMM-OneDrive] Using default white border theming");
    }
    
    // Always apply consistent text styling
    photoTime.style.color = 'white';
    photoTime.style.fontWeight = 'bold';
    if (photoLocation.innerHTML) {
      photoLocation.style.color = 'white';
      photoLocation.style.fontWeight = 'normal';
    }
  },

  socketNotificationReceived: function (noti, payload) {
    if (noti === "ERROR") {
      this.showErrorOverlay(String(payload));
    }
    if (noti === "SCAN_COMPLETE") {
      // make sure a photo request is queued
      console.log("[MMM-OneDrive] 📦 Scan complete - requesting photo");
      this.requestNextPhoto();
    }
    if (noti === "CLEAR_ERROR") {
      this.clearErrorOverlay("CLEAR_ERROR");
      this.requestNextPhoto();
    }
    if (noti === "UPDATE_STATUS") {
      const info = document.getElementById("ONEDRIVE_PHOTO_INFO");
      this.emitDomMutationTelemetry("update_status_info", { notification: noti, statusText: String(payload) });
      info.innerHTML = String(payload);
    }
    if (noti === "NO_PHOTO") {
      this.processingRequested = false;
      this.scheduleNoPhotoRetry("NO_PHOTO");
    }
    if (noti === "RENDER_PHOTO") {
      console.log("[MMM-OneDrive] 💾 Photo received from backend, caching:", payload.photo.filename);
      
      // Cache the photo data
      this.photoCache = payload;
      this.processingRequested = false;
      this.clearNoPhotoRetry("RENDER_PHOTO");
      this.noPhotoRetryCount = 0;
      
      // If this is the very first photo, display it immediately and start timer
      if (!this.displayTimer) {
        console.log("[MMM-OneDrive] 🎬 First photo - displaying immediately");
        this.displayCachedPhoto();
      } else {
        console.log("[MMM-OneDrive] 📦 Photo cached, waiting for display timer");
      }
    }
  },

  notificationReceived: function (noti, _payload, _sender) {
    if (noti === "ONEDRIVE_PHOTO_NEXT") {
      this.skipToNextPhoto();
    }
  },

  // ==================== NEW CACHING SYSTEM ==================== 
  clearNoPhotoRetry: function(reason: string) {
    if (this.noPhotoRetryTimer) {
      clearTimeout(this.noPhotoRetryTimer);
      this.noPhotoRetryTimer = null;
      console.log(`[MMM-OneDrive] Cleared no-photo retry timer (${reason})`);
    }
  },

  scheduleNoPhotoRetry: function(reason: string) {
    if (this.suspended) {
      console.log(`[MMM-OneDrive] No-photo retry deferred while suspended (${reason})`);
      return;
    }

    if (this.displayTimer) {
      console.log(`[MMM-OneDrive] No-photo retry skipped; display timer is active (${reason})`);
      return;
    }

    if (this.noPhotoRetryTimer) {
      console.log(`[MMM-OneDrive] No-photo retry already scheduled (${reason})`);
      return;
    }

    const retryDelayMs = Math.min(
      60000,
      Math.max(10000, 10000 * Math.pow(2, Math.min(this.noPhotoRetryCount, 2)))
    );
    this.noPhotoRetryCount++;
    console.warn(`[MMM-OneDrive] No photo available; retrying in ${Math.round(retryDelayMs / 1000)}s (${reason})`);
    this.noPhotoRetryTimer = setTimeout(() => {
      this.noPhotoRetryTimer = null;
      if (this.suspended) {
        console.log("[MMM-OneDrive] No-photo retry skipped because module is suspended");
        return;
      }
      this.requestNextPhoto();
    }, retryDelayMs);
  },

  requestNextPhoto: function() {
    if (this.processingRequested) {
      console.log("[MMM-OneDrive] Photo processing already in progress, skipping request");
      return;
    }
    
    this.clearNoPhotoRetry("requestNextPhoto");
    this.processingRequested = true;
    console.log("[MMM-OneDrive] ➤ Requesting next photo from backend");
    this.sendSocketNotification("NEXT_PHOTO", []);
  },

  getRendererMemorySnapshot: function() {
    const perf = window.performance as Performance & {
      memory?: {
        usedJSHeapSize?: number;
        totalJSHeapSize?: number;
        jsHeapSizeLimit?: number;
      };
    };

    if (!perf.memory) {
      return null;
    }

    const toMB = (bytes?: number) => typeof bytes === "number" ? Math.round(bytes / 1024 / 1024) : null;
    return {
      usedJSHeapMB: toMB(perf.memory.usedJSHeapSize),
      totalJSHeapMB: toMB(perf.memory.totalJSHeapSize),
      heapLimitMB: toMB(perf.memory.jsHeapSizeLimit),
    };
  },

  emitFrontendTelemetry: function(stage: string, payload: Record<string, any>) {
    const telemetry = {
      stage,
      ts: new Date().toISOString(),
      suspended: this.suspended,
      activeMainBlobUrl: !!this.currentBlobUrl,
      activeDebugBlobUrl: !!this.currentDebugBlobUrl,
      diagnostics: { ...this.blobDiagnostics },
      rendererMemory: this.getRendererMemorySnapshot(),
      ...payload,
    };

    console.log("[MMM-OneDrive] FRONTEND_TELEMETRY:", JSON.stringify(telemetry));
    this.sendSocketNotification("FRONTEND_TELEMETRY", telemetry);
  },

  emitDomMutationTelemetry: function(action: string, payload: Record<string, any> = {}) {
    if (this.config.debugDomTelemetry !== true) return;

    this.emitFrontendTelemetry("dom_mutation", {
      action,
      ...payload,
    });
  },

  clearErrorOverlay: function(reason: string) {
    const overlay = document.getElementById("ONEDRIVE_PHOTO_ERROR");
    if (!overlay) return;

    this.emitDomMutationTelemetry("error_overlay_remove", { reason });
    overlay.remove();
  },

  showErrorOverlay: function(message: string) {
    const wrapper = document.getElementById("ONEDRIVE_PHOTO");
    if (!wrapper) return;

    let overlay = document.getElementById("ONEDRIVE_PHOTO_ERROR");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "ONEDRIVE_PHOTO_ERROR";
      Object.assign(overlay.style, {
        position: "absolute",
        top: "10px",
        left: "10px",
        right: "10px",
        bottom: "10px",
        zIndex: "5",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        pointerEvents: "none",
      });
      wrapper.appendChild(overlay);
      this.emitDomMutationTelemetry("error_overlay_create");
    }

    overlay.textContent = "";
    const errMsgDiv = document.createElement("div");
    Object.assign(errMsgDiv.style, {
      maxWidth: "70vw",
      fontSize: "1.5em",
      padding: "16px",
      background: "rgba(0, 0, 0, 0.75)",
      color: "white",
      borderLeft: "4px solid #ff5555",
    });
    errMsgDiv.textContent = message;
    overlay.appendChild(errMsgDiv);
    this.emitDomMutationTelemetry("error_overlay_update", { message });
  },

  getBinaryPayloadSize: function(payload: any): number {
    if (!payload) return 0;
    if (typeof payload.length === "number") return payload.length;
    if (typeof payload.byteLength === "number") return payload.byteLength;
    if (Array.isArray(payload.data)) return payload.data.length;
    if (typeof payload.buffer?.byteLength === "number") return payload.buffer.byteLength;
    return 0;
  },

  getForegroundRenderState: function(current: HTMLElement, img: HTMLImageElement) {
    const currentStyle = window.getComputedStyle(current);
    const imageStyle = window.getComputedStyle(img);
    const currentRect = current.getBoundingClientRect();
    const imageRect = img.getBoundingClientRect();

    return {
      current: {
        display: currentStyle.display,
        opacity: currentStyle.opacity,
        visibility: currentStyle.visibility,
        zIndex: currentStyle.zIndex,
        overflow: currentStyle.overflow,
        animationName: currentStyle.animationName,
        animationDuration: currentStyle.animationDuration,
        rect: {
          width: Math.round(currentRect.width),
          height: Math.round(currentRect.height),
          top: Math.round(currentRect.top),
          left: Math.round(currentRect.left),
        },
      },
      image: {
        display: imageStyle.display,
        opacity: imageStyle.opacity,
        visibility: imageStyle.visibility,
        objectFit: imageStyle.objectFit,
        animationName: imageStyle.animationName,
        animationDuration: imageStyle.animationDuration,
        transform: imageStyle.transform,
        rect: {
          width: Math.round(imageRect.width),
          height: Math.round(imageRect.height),
          top: Math.round(imageRect.top),
          left: Math.round(imageRect.left),
        },
      },
    };
  },

  revokeTrackedBlobUrl: function(url: string | null, kind: 'main' | 'debug') {
    if (!url) return;
    URL.revokeObjectURL(url);
    if (kind === 'debug') {
      this.blobDiagnostics.debugRevoked++;
    } else {
      this.blobDiagnostics.mainRevoked++;
    }
  },

  revokePreparedBlobUrls: function(blobUrls: any) {
    this.revokeTrackedBlobUrl(blobUrls?.mainBlobUrl || null, 'main');
    this.revokeTrackedBlobUrl(blobUrls?.debugBlobUrl || null, 'debug');
  },

  commitPreparedBlobUrls: function(blobUrls: any) {
    const previousMainBlobUrl = blobUrls?.previousMainBlobUrl || null;
    const previousDebugBlobUrl = blobUrls?.previousDebugBlobUrl || null;

    this.currentBlobUrl = blobUrls?.mainBlobUrl || null;
    this.currentDebugBlobUrl = blobUrls?.debugBlobUrl || null;

    this.revokeTrackedBlobUrl(previousMainBlobUrl, 'main');
    this.revokeTrackedBlobUrl(previousDebugBlobUrl, 'debug');
  },

  displayCachedPhoto: function() {
    if (!this.photoCache) {
      console.warn("[MMM-OneDrive] ⚠ No cached photo available for display");
      return;
    }

    console.log("[MMM-OneDrive] 📺 Displaying cached photo:", this.photoCache.photo.filename);
    
    const { photo, photoBuffer, mimeType, album, interestingRectangleResult } = this.photoCache;
    const displayMode = this.photoCache.displayMode || "normal";
    const photoBufferSize = this.getBinaryPayloadSize(photoBuffer);
    const debugImageBufferSize = this.getBinaryPayloadSize(interestingRectangleResult?.debugImageBuffer);
    
    // Debug logging for troubleshooting
    console.debug("[MMM-OneDrive] Photo cache contents:", {
      hasPhotoBuffer: !!photoBuffer,
      photoBufferSize,
      mimeType,
      hasInterestingRectangleResult: !!interestingRectangleResult,
      hasDebugImageBuffer: !!interestingRectangleResult?.debugImageBuffer,
      debugImageBufferSize,
      displayMode
    });
    
    const previousMainBlobUrl = this.currentBlobUrl;
    const previousDebugBlobUrl = this.currentDebugBlobUrl;

    // Convert raw buffer to Blob URL (more efficient than base64)
    const blob = new Blob([photoBuffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    this.blobDiagnostics.mainCreated++;

    // Handle debug image if present (convert binary buffer to blob URL)
    let displayUrl = url; // Default to main photo blob URL
    let debugBlobUrl: string | null = null;
    
    if (interestingRectangleResult?.debugImageBuffer) {
      try {
        console.debug("[MMM-OneDrive] 🔍 Processing debug image buffer...");
        
        // Convert debug image buffer to blob URL
        const debugBlob = new Blob([interestingRectangleResult.debugImageBuffer], { type: 'image/jpeg' });
        debugBlobUrl = URL.createObjectURL(debugBlob);
        this.blobDiagnostics.debugCreated++;

        // Use debug image for display
        displayUrl = debugBlobUrl;
        
        console.debug(`[MMM-OneDrive] ✅ Created debug image blob URL (${interestingRectangleResult.debugImageBuffer.length} bytes)`);
        
      } catch (error) {
        console.error(`[MMM-OneDrive] ❌ Failed to create debug image blob URL:`, error);
        // Fall back to main image
        displayUrl = url;
      }
    } else if (this.currentDebugBlobUrl) {
      console.debug("[MMM-OneDrive] ℹ️ No debug image buffer found, using main image");
    }
    
    console.debug(`[MMM-OneDrive] Display URL type: ${displayUrl.startsWith('blob:') ? 'blob' : 'other'}`);
    const displaySequence = this.blobDiagnostics.displays + 1;
    const displayUrlKind = displayUrl === url ? 'main' : 'debug';
    this.emitFrontendTelemetry("blob_prepared", {
      filename: photo.filename,
      photoId: photo.id,
      displaySequence,
      photoBufferSize,
      debugImageBufferSize,
      mimeType,
      displayMode,
      displayUrlKind,
      mainBlobUrlLength: url.length,
      debugBlobUrlLength: debugBlobUrl?.length || 0,
    });
    
    this.render(displayUrl, photo, album, interestingRectangleResult, {
      displaySequence,
      displayUrlKind,
      photoBufferSize,
      debugImageBufferSize,
      mimeType,
      displayMode,
    }, {
      mainBlobUrl: url,
      debugBlobUrl,
      previousMainBlobUrl,
      previousDebugBlobUrl,
      displayUrlKind,
    });
    this.blobDiagnostics.displays++;
    this.emitFrontendTelemetry("display_scheduled", {
      filename: photo.filename,
      photoId: photo.id,
      displaySequence,
      photoBufferSize,
      debugImageBufferSize,
      mimeType,
      displayMode,
      displayUrlKind,
    });
    
    // Start next photo processing immediately after consuming cached photo
    this.requestNextPhoto();
    
    // Schedule next display
    this.scheduleNextDisplay();
  },

  scheduleNextDisplay: function() {
    if (this.displayTimer) {
      clearTimeout(this.displayTimer);
    }
    
    console.log(`[MMM-OneDrive] ⏰ Next photo scheduled in ${this.config.updateInterval/1000}s`);
    this.displayTimer = setTimeout(() => {
      this.displayCachedPhoto();
    }, this.config.updateInterval);
  },

  skipToNextPhoto: function() {
    console.log("[MMM-OneDrive] ⏭ Skipping to next photo (user triggered)");
    if (this.displayTimer) {
      clearTimeout(this.displayTimer);
    }
    this.displayCachedPhoto();
  },

  // ==================== KEN BURNS DYNAMIC ANIMATION ==================== 
  createStaticKenBurnsKeyframes: function(): void {
    // Only create once
    if (document.getElementById('ken-burns-keyframes')) return;
    
    const keyframeStyles = `
      /* Hardware acceleration optimization for Ken Burns */
      #ONEDRIVE_PHOTO_CURRENT, #ONEDRIVE_PHOTO_CURRENT img {
        /* Force GPU acceleration */
        will-change: transform, opacity;
        transform-style: preserve-3d;
        backface-visibility: hidden;
        
        /* Optimize rendering */
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
        
        /* Ensure hardware compositing */
        transform: translateZ(0);
      }

      /* Static animation - fade in/out only, no movement */
      @keyframes ken-burns-static {
        0% {
          opacity: 0;
        }
        10% {
          opacity: 1;
        }
        90% {
          opacity: 1;
        }
        100% {
          opacity: 0;
        }
      }

      /* Zoom out animation - start zoomed in, end at natural size */
      @keyframes ken-burns-zoom-out {
        0% {
          opacity: 0;
          transform: scale3d(var(--start-scale, 1.5), var(--start-scale, 1.5), 1) 
                     translate3d(var(--start-x, 0%), var(--start-y, 0%), 0);
        }
        10% {
          opacity: 1;
        }
        90% {
          opacity: 1;
        }
        100% {
          opacity: 0;
          transform: scale3d(1.0, 1.0, 1) translate3d(0%, 0%, 0);
        }
      }

      /* Zoom in animation - start at natural size, end zoomed in */
      @keyframes ken-burns-zoom-in {
        0% {
          opacity: 0;
          transform: scale3d(1.0, 1.0, 1) translate3d(0%, 0%, 0);
        }
        10% {
          opacity: 1;
        }
        90% {
          opacity: 1;
        }
        100% {
          opacity: 0;
          transform: scale3d(var(--end-scale, 1.3), var(--end-scale, 1.3), 1) 
                     translate3d(var(--end-x, 0%), var(--end-y, 0%), 0);
        }
      }

      /* Fast zoom out - starts quickly then slows down */
      @keyframes ken-burns-zoom-out-fast {
        0% {
          opacity: 0;
          transform: scale3d(var(--start-scale, 2.0), var(--start-scale, 2.0), 1) 
                     translate3d(var(--start-x, 0%), var(--start-y, 0%), 0);
        }
        10% {
          opacity: 1;
        }
        30% {
          transform: scale3d(var(--mid-scale, 1.2), var(--mid-scale, 1.2), 1) 
                     translate3d(var(--mid-x, 0%), var(--mid-y, 0%), 0);
        }
        90% {
          opacity: 1;
        }
        100% {
          opacity: 0;
          transform: scale3d(1.0, 1.0, 1) translate3d(0%, 0%, 0);
        }
      }
    `;
    
    const styleElement = document.createElement('style');
    styleElement.id = 'ken-burns-keyframes';
    styleElement.textContent = keyframeStyles;
    document.head.appendChild(styleElement);
  },

  // ==================== BACKDROP STATIC ANIMATION ====================
createStaticBackdropKeyframes: function(): void {
  // Only create once
  if (document.getElementById('backdrop-static')) return;
  
  const staticKeyframes = `
    @keyframes backdrop-cycle {
      0% {
        opacity: 0;
      }
      10% {
        opacity: 1;
      }
      90% {
        opacity: 1;
      }
      100% {
        opacity: 0;
      }
    }
  `;
  
  const styleElement = document.createElement('style');
  styleElement.id = 'backdrop-static';
  styleElement.textContent = staticKeyframes;
  document.head.appendChild(styleElement);
},

  render: function (url: string, target: OneDriveMediaItem, album: DriveItem, visionResults?: any, displayTelemetry?: any, blobUrls?: any) {
    if (this.suspended) {
      console.debug("[MMM-OneDrive] Module is suspended, skipping render");
      this.revokePreparedBlobUrls(blobUrls);
      return;
    }

    const focalPoint = visionResults?.focalPoint || null;
    const startDt = new Date();
    const back = document.getElementById("ONEDRIVE_PHOTO_BACKDROP");
    const current = document.getElementById("ONEDRIVE_PHOTO_CURRENT");
    const renderGeneration = ++this.renderGeneration;
    const totalDuration = this.config.updateInterval / 1000;
    const forceOriginalStatic = displayTelemetry?.displayMode === "originalStatic";

    const img = document.createElement("img");
    img.style.width = "100%";
    img.style.height = "100%";
    img.style.objectFit = "contain";
    img.style.display = "block";

    this.emitFrontendTelemetry("render_start", {
      filename: target.filename,
      photoId: target.id,
      hasFocalPoint: !!focalPoint,
      debugAlwaysStaticImage: this.config.debugAlwaysStaticImage === true,
      forceOriginalStatic,
      ...displayTelemetry,
    });

    img.onload = () => {
      if (renderGeneration !== this.renderGeneration) {
        this.emitFrontendTelemetry("foreground_swap_stale", {
          filename: target.filename,
          photoId: target.id,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          elapsedMs: new Date().getTime() - startDt.getTime(),
          ...displayTelemetry,
        });
        this.revokePreparedBlobUrls(blobUrls);
        return;
      }

      this.emitFrontendTelemetry("foreground_swap_ready", {
        filename: target.filename,
        photoId: target.id,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        elapsedMs: new Date().getTime() - startDt.getTime(),
        ...displayTelemetry,
      });

      if (this.config.leftMargin) {
        let clipWrapper = document.getElementById("ONEDRIVE_PHOTO_CLIP_WRAPPER");
        if (!clipWrapper) {
          clipWrapper = document.createElement("div");
          clipWrapper.id = "ONEDRIVE_PHOTO_CLIP_WRAPPER";
          clipWrapper.style.position = "absolute";
          clipWrapper.style.overflow = "hidden";
          clipWrapper.style.top = "10px";
          clipWrapper.style.bottom = "10px";

          const parent = current.parentNode;
          this.emitDomMutationTelemetry("create_clip_wrapper", {
            filename: target.filename,
            photoId: target.id,
            ...displayTelemetry,
          });
          parent.insertBefore(clipWrapper, current);
          clipWrapper.appendChild(current);
        }

        this.emitDomMutationTelemetry("apply_clip_wrapper_layout", {
          filename: target.filename,
          photoId: target.id,
          leftMargin: this.config.leftMargin,
          ...displayTelemetry,
        });
        clipWrapper.style.left = this.config.leftMargin;
        clipWrapper.style.right = "10px";
        current.style.left = "0";
        current.style.right = "0";
        current.style.top = "0";
        current.style.bottom = "0";
        current.style.width = "100%";
        current.style.height = "100%";
        current.style.overflow = "";
      } else {
        const clipWrapper = document.getElementById("ONEDRIVE_PHOTO_CLIP_WRAPPER");
        if (clipWrapper) {
          const parent = clipWrapper.parentNode;
          this.emitDomMutationTelemetry("remove_clip_wrapper", {
            filename: target.filename,
            photoId: target.id,
            ...displayTelemetry,
          });
          parent.insertBefore(current, clipWrapper);
          parent.removeChild(clipWrapper);

          current.style.left = "10px";
          current.style.right = "10px";
          current.style.top = "10px";
          current.style.bottom = "10px";
        }
      }

      this.emitDomMutationTelemetry("foreground_clear", {
        filename: target.filename,
        photoId: target.id,
        ...displayTelemetry,
      });
      current.textContent = "";
      this.emitDomMutationTelemetry("foreground_append_image", {
        filename: target.filename,
        photoId: target.id,
        foregroundState: this.getForegroundRenderState(current, img),
        ...displayTelemetry,
      });
      current.appendChild(img);

      this.emitDomMutationTelemetry("backdrop_clear", {
        filename: target.filename,
        photoId: target.id,
        ...displayTelemetry,
      });
      back.style.backgroundImage = "";
      this.emitDomMutationTelemetry("backdrop_set_image", {
        filename: target.filename,
        photoId: target.id,
        ...displayTelemetry,
      });
      back.style.backgroundImage = `url(${url})`;
      this.emitDomMutationTelemetry("backdrop_animation_reset", {
        filename: target.filename,
        photoId: target.id,
        ...displayTelemetry,
      });
      back.style.animation = 'none';
      back.offsetHeight;
      if (forceOriginalStatic) {
        this.emitDomMutationTelemetry("backdrop_animation_suppressed", {
          filename: target.filename,
          photoId: target.id,
          reason: "original_static_fallback",
          ...displayTelemetry,
        });
      } else {
        this.createStaticBackdropKeyframes();
        this.emitDomMutationTelemetry("backdrop_animation_start", {
          filename: target.filename,
          photoId: target.id,
          animationName: "backdrop-cycle",
          animationDuration: `${totalDuration}s`,
          ...displayTelemetry,
        });
        back.style.animation = `backdrop-cycle ${totalDuration}s linear forwards`;
      }

      if (forceOriginalStatic) {
        if (current.kenBurnsAnimation) {
          this.emitDomMutationTelemetry("foreground_animation_cancel", {
            filename: target.filename,
            animationType: "original_static_fallback",
          });
          current.kenBurnsAnimation.cancel();
          delete current.kenBurnsAnimation;
        }

        this.emitDomMutationTelemetry("foreground_animation_suppressed", {
          filename: target.filename,
          photoId: target.id,
          reason: "original_static_fallback",
          ...displayTelemetry,
        });
        current.style.removeProperty('animation');
        current.style.overflow = 'hidden';
        current.classList.remove("animated");
        img.style.animation = 'none';
        img.style.opacity = '1';
        img.style.transform = 'none';
        img.style.willChange = 'auto';
      } else if (this.config.kenBurnsEffect !== false) {
        if (this.config.debugAlwaysStaticImage === true) {
          this.applyCSSKenBurns(current, 50, 50, target, totalDuration, null, {
            type: 'static',
            reason: 'debug_always_static_image',
          });
        } else if (focalPoint) {
          const imageWidth = Number(target.mediaMetadata?.width);
          const imageHeight = Number(target.mediaMetadata?.height);

          if (imageWidth && imageHeight) {
            const focalCenterX = (focalPoint.x + focalPoint.width / 2) / imageWidth;
            const focalCenterY = (focalPoint.y + focalPoint.height / 2) / imageHeight;

            let cropX = focalCenterX * 100;
            let cropY = focalCenterY * 100;

            cropX = Math.max(20, Math.min(80, cropX));
            cropY = Math.max(20, Math.min(80, cropY));

            console.log(`[MMM-OneDrive] Using face-detected focal point: ${cropX.toFixed(1)}%, ${cropY.toFixed(1)}%`);
            this.applyKenBurnsAnimation(current, cropX, cropY, target, focalPoint, visionResults);
          } else {
            console.warn(`[MMM-OneDrive] Missing image dimensions for focal point conversion, using random`);
            const cropX = Math.random() * 60 + 20;
            const cropY = Math.random() * 60 + 20;
            this.applyKenBurnsAnimation(current, cropX, cropY, target, focalPoint, visionResults);
          }
        } else {
          const cropX = Math.random() * 60 + 20;
          const cropY = Math.random() * 60 + 20;

          console.log(`[MMM-OneDrive] Using random focal point: ${cropX.toFixed(1)}%, ${cropY.toFixed(1)}%`);
          this.applyKenBurnsAnimation(current, cropX, cropY, target, null, visionResults);
        }
      } else {
        this.emitDomMutationTelemetry("foreground_animation_clear", {
          filename: target.filename,
          photoId: target.id,
          ...displayTelemetry,
        });
        current.style.removeProperty('animation');
        current.style.removeProperty('overflow');
      }

      this.applyCommonStyling(current, target, album, startDt, forceOriginalStatic || this.config.kenBurnsEffect !== false, visionResults);
      this.commitPreparedBlobUrls(blobUrls);

      this.emitFrontendTelemetry("foreground_swap_committed", {
        filename: target.filename,
        photoId: target.id,
        elapsedMs: new Date().getTime() - startDt.getTime(),
        foregroundState: this.getForegroundRenderState(current, img),
        ...displayTelemetry,
      });

      this.blobDiagnostics.imageLoad++;
      this.emitFrontendTelemetry("image_load", {
        filename: target.filename,
        photoId: target.id,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        elapsedMs: new Date().getTime() - startDt.getTime(),
        foregroundState: this.getForegroundRenderState(current, img),
        ...displayTelemetry,
      });

      setTimeout(() => {
        if (!current.contains(img)) return;
        this.emitFrontendTelemetry("foreground_style_snapshot", {
          filename: target.filename,
          photoId: target.id,
          elapsedMs: new Date().getTime() - startDt.getTime(),
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          foregroundState: this.getForegroundRenderState(current, img),
          ...displayTelemetry,
        });
      }, 1500);
    };

    img.onerror = () => {
      this.blobDiagnostics.imageError++;
      this.emitFrontendTelemetry("image_error", {
        filename: target.filename,
        photoId: target.id,
        elapsedMs: new Date().getTime() - startDt.getTime(),
        foregroundState: this.getForegroundRenderState(current, img),
        ...displayTelemetry,
      });
      this.revokePreparedBlobUrls(blobUrls);
    };

    img.src = url;
  },

  // ==================== MAIN ANIMATION LOGIC ====================

  applyKenBurnsAnimation: function(current: HTMLElement, cropX: number, cropY: number, target: OneDriveMediaItem, focalPoint?: any, visionResults?: any): void {
    const totalDuration = (this.config.updateInterval/1000);
    
    // Use animation type from backend if available, otherwise fall back to default
    const animationType = visionResults?.animationType || 'zoom_out'; // Default fallback
    const animationReason = visionResults?.animationReason || 'no_backend_data';
    
    console.log(`[MMM-OneDrive] 🎬 Using backend animation decision: ${animationType} (${animationReason}) for ${target.filename}`);
    
    this.applyCSSKenBurns(current, cropX, cropY, target, totalDuration, focalPoint, {
      type: animationType,
      reason: animationReason
    });
  },

  // CSS keyframes implementation for IMG elements - optimized for Pi performance
  applyCSSKenBurns: function(current: HTMLElement, cropX: number, cropY: number, target: OneDriveMediaItem, totalDuration: number, focalPoint?: any, animationType?: any): void {
    // Create the CSS keyframes first
    this.createStaticKenBurnsKeyframes();
    
    // Get image dimensions for scale calculation
    const imageWidth = Number(target.mediaMetadata?.width) || 0;
    const imageHeight = Number(target.mediaMetadata?.height) || 0;
    
    // We're using IMG elements - get the img element to animate
    const imgElement = current.querySelector('img') as HTMLImageElement;
    if (!imgElement) {
      console.warn(`[MMM-OneDrive] Missing image element for Ken Burns animation: ${target.filename}`);
      return;
    }
    
    // Cancel any existing animation
    if (current.kenBurnsAnimation) {
      this.emitDomMutationTelemetry("foreground_animation_cancel", {
        filename: target.filename,
        animationType: animationType?.type || 'static',
      });
      current.kenBurnsAnimation.cancel();
      delete current.kenBurnsAnimation;
    }
    
    // Reset img element to clean state
    this.emitDomMutationTelemetry("foreground_image_animation_reset", {
      filename: target.filename,
      animationType: animationType?.type || 'static',
    });
    imgElement.style.animation = 'none';
    imgElement.style.opacity = '1';
    imgElement.style.transform = '';
    current.style.overflow = 'hidden'; // Keep overflow on container
    
    // Apply hardware acceleration to IMG element
    imgElement.style.willChange = 'transform, opacity';
    imgElement.style.backfaceVisibility = 'hidden';
    imgElement.style.transformStyle = 'preserve-3d';
    imgElement.style.transformOrigin = 'center center';

    // Handle different animation types
    switch (animationType?.type || 'static') {
      case 'static':
        // Static animation - just fade in/out, no movement
        this.emitDomMutationTelemetry("foreground_animation_start", {
          filename: target.filename,
          animationName: "ken-burns-static",
          animationDuration: `${totalDuration}s`,
          animationReason: animationType.reason,
        });
        imgElement.style.animation = `ken-burns-static ${totalDuration}s linear forwards`;
        console.debug(`[MMM-OneDrive] Applied static animation (${animationType.reason})`);
        break;
        
      case 'zoom_out':
        // Zoom out - start zoomed in, end at natural size
        this.applyZoomOutAnimation(imgElement, cropX, cropY, focalPoint, totalDuration, imageWidth, imageHeight, false);
        console.debug(`[MMM-OneDrive] Applied zoom out animation (${animationType.reason})`);
        break;
        
      case 'zoom_out_fast':
        // Fast zoom out - starts quickly then slows down
        this.applyZoomOutAnimation(imgElement, cropX, cropY, focalPoint, totalDuration, imageWidth, imageHeight, true);
        console.debug(`[MMM-OneDrive] Applied fast zoom out animation (${animationType.reason})`);
        break;
        
      case 'zoom_in':
        // Zoom in - start at natural size, end zoomed in
        this.applyZoomInAnimation(imgElement, cropX, cropY, focalPoint, totalDuration, imageWidth, imageHeight);
        console.debug(`[MMM-OneDrive] Applied zoom in animation (${animationType.reason})`);
        break;
        
      default:
        // Fallback to static
        this.emitDomMutationTelemetry("foreground_animation_start", {
          filename: target.filename,
          animationName: "ken-burns-static",
          animationDuration: `${totalDuration}s`,
          animationReason: animationType?.reason || "unknown_animation_type",
        });
        imgElement.style.animation = `ken-burns-static ${totalDuration}s linear forwards`;
        console.warn(`[MMM-OneDrive] Unknown animation type: ${animationType?.type}, using static`);
    }

    // Store a reference for cleanup (create a fake Animation object for compatibility)
    const fakeAnimation = {
      cancel: () => {
        imgElement.style.animation = 'none';
        imgElement.style.removeProperty('--start-scale');
        imgElement.style.removeProperty('--start-x');
        imgElement.style.removeProperty('--start-y');
        imgElement.style.removeProperty('--end-scale');
        imgElement.style.removeProperty('--end-x');
        imgElement.style.removeProperty('--end-y');
        imgElement.style.removeProperty('--mid-scale');
        imgElement.style.removeProperty('--mid-x');
        imgElement.style.removeProperty('--mid-y');
      }
    };
    current.kenBurnsAnimation = fakeAnimation as Animation;

    console.debug("[MMM-OneDrive] CSS Ken Burns animation started:", { 
      animationType: animationType?.type || 'static',
      totalDuration: `${totalDuration}s`,
      filename: target.filename,
      hasFocalPoint: !!focalPoint
    });
  },

  /**
   * Apply zoom out animation parameters
   */
  applyZoomOutAnimation: function(imgElement: HTMLImageElement, cropX: number, cropY: number, focalPoint?: any, totalDuration?: number, imageWidth?: number, imageHeight?: number, isFast?: boolean): void {
    let startScale = 1.5; // Default
    let startTranslateX = 0;
    let startTranslateY = 0;
    
    // For fast zoom out, use larger starting scale
    if (isFast) {
      startScale = 2.0;
    }
    
    // Calculate optimal starting scale based on focal point rectangle
    if (focalPoint && imageWidth && imageHeight) {
      const focalWidthPercent = (focalPoint.width / imageWidth) * 100;
      const focalHeightPercent = (focalPoint.height / imageHeight) * 100;
      
      const scaleForWidth = 100 / focalWidthPercent;
      const scaleForHeight = 100 / focalHeightPercent;
      const optimalScale = Math.min(scaleForWidth, scaleForHeight);
      
      // For fast zoom out, increase the starting scale even more
      const scaleMultiplier = isFast ? 1.3 : 1.0;
      startScale = Math.max(1.1, Math.min(2.5, optimalScale * scaleMultiplier));
      
      // Calculate pan to center focal point
      if (this.config.kenBurnsCenterStart !== false) {
        startTranslateX = 50 - cropX;
        startTranslateY = 50 - cropY;
      }
    }
    
    // Set CSS custom properties
    imgElement.style.setProperty('--start-scale', startScale.toString());
    imgElement.style.setProperty('--start-x', `${startTranslateX}%`);
    imgElement.style.setProperty('--start-y', `${startTranslateY}%`);
    
    // For fast zoom out, set mid-point properties
    if (isFast) {
      const midScale = 1.0 + (startScale - 1.0) * 0.3; // 30% of the way to final scale
      const midTranslateX = startTranslateX * 0.3; // 30% of the way to final position
      const midTranslateY = startTranslateY * 0.3;
      
      imgElement.style.setProperty('--mid-scale', midScale.toString());
      imgElement.style.setProperty('--mid-x', `${midTranslateX}%`);
      imgElement.style.setProperty('--mid-y', `${midTranslateY}%`);
      
      this.emitDomMutationTelemetry("foreground_animation_start", {
        animationName: "ken-burns-zoom-out-fast",
        animationDuration: `${totalDuration}s`,
      });
      imgElement.style.animation = `ken-burns-zoom-out-fast ${totalDuration}s ease-out forwards`;
    } else {
      this.emitDomMutationTelemetry("foreground_animation_start", {
        animationName: "ken-burns-zoom-out",
        animationDuration: `${totalDuration}s`,
      });
      imgElement.style.animation = `ken-burns-zoom-out ${totalDuration}s linear forwards`;
    }
  },

  /**
   * Apply zoom in animation parameters  
   */
  applyZoomInAnimation: function(imgElement: HTMLImageElement, cropX: number, cropY: number, focalPoint?: any, totalDuration?: number, imageWidth?: number, imageHeight?: number): void {
    let endScale = 1.3; // Conservative zoom in
    let endTranslateX = 0;
    let endTranslateY = 0;
    
    // Calculate optimal ending scale and position based on focal point
    if (focalPoint && imageWidth && imageHeight) {
      const focalWidthPercent = (focalPoint.width / imageWidth) * 100;
      const focalHeightPercent = (focalPoint.height / imageHeight) * 100;
      
      const scaleForWidth = 80 / focalWidthPercent; // Show 80% of focal area
      const scaleForHeight = 80 / focalHeightPercent;
      const optimalScale = Math.min(scaleForWidth, scaleForHeight);
      
      endScale = Math.max(1.1, Math.min(2.0, optimalScale)); // More conservative for zoom in
      
      // Calculate pan to center focal point at end
      if (this.config.kenBurnsCenterStart !== false) {
        endTranslateX = 50 - cropX;
        endTranslateY = 50 - cropY;
      }
    }
    
    // Set CSS custom properties
    imgElement.style.setProperty('--end-scale', endScale.toString());
    imgElement.style.setProperty('--end-x', `${endTranslateX}%`);
    imgElement.style.setProperty('--end-y', `${endTranslateY}%`);
    
    this.emitDomMutationTelemetry("foreground_animation_start", {
      animationName: "ken-burns-zoom-in",
      animationDuration: `${totalDuration}s`,
    });
    imgElement.style.animation = `ken-burns-zoom-in ${totalDuration}s linear forwards`;
  },

  applyCommonStyling: function(current: HTMLElement, target: OneDriveMediaItem, album: DriveItem, startDt: Date, kenBurnsActive?: boolean, visionResults?: any): void {
    // ==================== END KEN BURNS EFFECT ==================== 
    
    // Only add animated class if Ken Burns is not active (to avoid animation conflicts)
    if (!kenBurnsActive) {
      this.emitDomMutationTelemetry("foreground_add_animated_class", {
        filename: target.filename,
        photoId: target.id,
      });
      current.classList.add("animated");
    }
    
    const info = document.getElementById("ONEDRIVE_PHOTO_INFO");
    if (this.config.autoInfoPosition) {
      let op: AutoInfoPositionFunction = (_album, _target) => {
        const now = new Date();
        const q = Math.floor(now.getMinutes() / 15);
        const r = [
          [0, "none", "none", 0],
          ["none", "none", 0, 0],
          ["none", 0, 0, "none"],
          [0, 0, "none", "none"],
        ];
        return r[q];
      };
      if (typeof this.config.autoInfoPosition === "function") {
        op = this.config.autoInfoPosition;
      }
      const [top, left, bottom, right] = op(album, target);
      info.style.setProperty("--top", String(top));
      info.style.setProperty("--left", String(left));
      info.style.setProperty("--bottom", String(bottom));
      info.style.setProperty("--right", String(right));
    } else {
      info.style.setProperty("--bottom", "10px");
      info.style.setProperty("--right", "10px");
    }
    this.emitDomMutationTelemetry("info_clear", {
      filename: target.filename,
      photoId: target.id,
    });
    info.innerHTML = "";
    
    const photoTime = document.createElement("div");
    photoTime.classList.add("photoTime");
    photoTime.innerHTML = this.config.timeFormat === "relative" ? moment(target.mediaMetadata.dateTimeOriginal).fromNow() : moment(target.mediaMetadata.dateTimeOriginal).format(this.config.timeFormat);
    
    // Add location info if available
    const photoLocation = document.createElement("div");
    photoLocation.classList.add("photoLocation");
    if (target.mediaMetadata.location) {
      const location = target.mediaMetadata.location;
      if (location.city || location.state || location.country) {
        const locationParts = [location.city];
        
        // Include state if: (US or Canada) OR (no city available)
        if (location.state && ((location.country?.toLowerCase() === "united states" || location.country?.toLowerCase() === "canada") || !location.city)) {
          locationParts.push(location.state);
        }
        
        if (location.country) {
          locationParts.push(location.country);
        }
        
        photoLocation.innerHTML = locationParts.filter(Boolean).join(", ");
      } else if (location.latitude && location.longitude) {
        photoLocation.innerHTML = `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}`;
      }
    }
    
    // Apply new color theming: vibrant color for border/background, white text with bold date
    if (visionResults?.colorAnalysis?.dominantColors?.length > 0) {
      try {
        const vibrantColor = this.getMostVibrantColor(visionResults.colorAnalysis.dominantColors);
        this.applyPhotoInfoStyling(info, photoTime, photoLocation, vibrantColor);
        
      } catch (error) {
        console.warn("[MMM-OneDrive] Failed to apply color theming:", error);
        // Fallback to default styling
        this.applyPhotoInfoStyling(info, photoTime, photoLocation);
      }
    } else {
      // No color analysis available, use default theming
      this.applyPhotoInfoStyling(info, photoTime, photoLocation);
    }
    
    const infoText = document.createElement("div");
    infoText.classList.add("infoText");

    infoText.appendChild(photoTime);
    if (photoLocation.innerHTML) {
      infoText.appendChild(photoLocation);
    }
    this.emitDomMutationTelemetry("info_append_text", {
      filename: target.filename,
      photoId: target.id,
      hasLocation: !!photoLocation.innerHTML,
    });
    info.appendChild(infoText);
    console.debug("[MMM-OneDrive] render image done",
      JSON.stringify({
        id: target.id,
        filename: target.filename,
        duration: new Date().getTime() - startDt.getTime(),
      }));
    // this.sendSocketNotification("IMAGE_LOADED", {
    //   id: target.id,
    //   filename: target.filename,
    //   indexOfPhotos: target._indexOfPhotos,
    // });
  },

  getDom: function () {
    const wrapper = document.createElement("div");
    wrapper.id = "ONEDRIVE_PHOTO";
    const back = document.createElement("div");
    back.id = "ONEDRIVE_PHOTO_BACKDROP";
    const current = document.createElement("div");
    current.id = "ONEDRIVE_PHOTO_CURRENT";
    if (this.data.position.search("fullscreen") === -1) {
      if (this.config.showWidth) wrapper.style.width = this.config.showWidth + "px";
      if (this.config.showHeight) wrapper.style.height = this.config.showHeight + "px";
    }
    current.addEventListener("animationend", () => {
      current.classList.remove("animated");
    });
    const info = document.createElement("div");
    info.id = "ONEDRIVE_PHOTO_INFO";
    info.innerHTML = "Loading...";
    wrapper.appendChild(back);
    wrapper.appendChild(current);
    wrapper.appendChild(info);
    console.info("[MMM-OneDrive] Dom updated!");
    return wrapper;
  },

  suspend() {
    console.log("[MMM-OneDrive] 💤 Module suspended - stopping display timer");
    if (this.displayTimer) {
      clearTimeout(this.displayTimer);
      this.displayTimer = null;
    }
    this.clearNoPhotoRetry("suspend");

    this.sendSocketNotification("MODULE_SUSPENDED", undefined);
    this.suspended = true;
  },

  resume() {
    console.log("[MMM-OneDrive] 🔄 Module resumed - restarting display cycle");
    this.sendSocketNotification("MODULE_RESUMED", undefined);
    this.suspended = false;
    // Restart the display cycle if we have cached photos
    if (this.photoCache && !this.displayTimer) {
      this.scheduleNextDisplay();
    } else if (!this.photoCache && !this.processingRequested) {
      this.requestNextPhoto();
    }
  },
});
