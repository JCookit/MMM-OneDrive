const { describe, it, expect, beforeEach, jest } = require("@jest/globals");
jest.mock("canvas", () => ({ createCanvas: jest.fn(), loadImage: jest.fn() }), { virtual: true });
jest.mock("sharp", () => jest.fn(), { virtual: true });
jest.mock("./fetchItem-node", () => ({
  ...jest.requireActual("./fetchItem-node"),
  fetchToUint8Array: jest.fn(async () => { throw new Error("Simulated image fetch failure"); }),
}));
jest.mock("./OneDrivePhotos", () => jest.fn());
const OneDrivePhotos = require("./OneDrivePhotos");
const Helper = require("./node_helper");
const logger = require("./tests/logger.mock");
const fs = require("fs");
const os = require("os");
const path = require("path");
const album = { id: "album1", driveId: "owner", key: "owner:album1", name: "Family" };
const photo = { id: "owner:photo", _driveItemId: "photo", _sharedAlbumKey: album.key, mimeType: "image/jpeg", mediaMetadata: { dateTimeOriginal: "2026-01-01" }, parentReference: { driveId: "owner" } };

describe("shared album source integration", () => {
  let helper, api;
  beforeEach(async () => {
    jest.clearAllMocks();
    api = {
      on: jest.fn(),
      resolveSharedAlbum: jest.fn().mockResolvedValue(album),
      getImageFromSharedAlbum: jest.fn().mockResolvedValue([structuredClone(photo)]),
      getImageFromAlbum: jest.fn().mockResolvedValue([{ ...photo, id: "own-photo", _albumId: "own-album" }]),
      getImageFromFolder: jest.fn().mockResolvedValue([{ ...photo, id: "folder-photo", _folderId: "own-folder" }]),
    };
    OneDrivePhotos.mockImplementation(() => api);
    helper = new Helper();
    Object.assign(helper, {
      selectedAlbums: [], selectedFolders: [], selectedSharedAlbums: [],
      photoRefreshPointer: 0, localPhotoList: [],
      CACHE_SHARED_ALBUMS_PATH: "shared-album-cache.json",
      startUIRenderClock: jest.fn(), tryToIntitialize: jest.fn(),
      writeFileSafe: jest.fn().mockResolvedValue(), saveCacheConfig: jest.fn().mockResolvedValue(),
      calculateConfigHash: jest.fn().mockResolvedValue("hash"),
      sendSocketNotification: jest.fn(),
    });
    await helper.initializeAfterLoading({ sharedAlbums: [{ shareUrl: "https://1drv.ms/a/example" }], sort: "new", condition: {} });
  });

  it("indexes a shared-only configuration without querying owned albums", async () => {
    helper.getAlbums = jest.fn();
    helper.saveAlbumListCache = jest.fn().mockResolvedValue();
    helper.savePhotoListCache = jest.fn();
    await helper.scanJob();
    expect(helper.getAlbums).not.toHaveBeenCalled();
    expect(helper.localPhotoList).toEqual([expect.objectContaining(photo)]);
    expect(helper.sendSocketNotification).toHaveBeenCalledWith("SCAN_COMPLETE");
    expect(helper.saveCacheConfig).toHaveBeenCalledWith("CACHE_HASH", "hash");
  });

  it("skips broken links and deduplicates albums by owning drive plus item ID", async () => {
    helper.config.sharedAlbums = [{}, {}, {}];
    api.resolveSharedAlbum.mockRejectedValueOnce(new Error("No access")).mockResolvedValue(album);
    await helper.getSharedAlbumList();
    expect(helper.selectedSharedAlbums).toEqual([album]);
    expect(logger.info).toHaveBeenCalledWith(expect.any(String), "Finish Shared Album scanning", expect.objectContaining({
      configuredCount: 3, selectedCount: 1, failedCount: 1, duplicateCount: 1,
      elapsedMs: expect.any(Number)
    }));
    expect(helper.writeFileSafe).toHaveBeenCalledWith("shared-album-cache.json", JSON.stringify([album], null, 4), "Shared album list cache");
  });

  it("mixes the three sources and tolerates a failed shared album", async () => {
    helper.selectedAlbums = [{ id: "own-album", name: "Mine" }];
    helper.selectedFolders = [{ id: "own-folder", name: "Folder" }];
    helper.selectedSharedAlbums = [album, { ...album, id: "broken" }];
    api.getImageFromSharedAlbum.mockResolvedValueOnce([structuredClone(photo)]).mockRejectedValueOnce(new Error("Access revoked"));
    await helper.getImageList();
    expect(helper.localPhotoList.map(p => p.id)).toEqual(expect.arrayContaining(["own-photo", "owner:photo", "folder-photo"]));
    expect(helper.localPhotoList).toHaveLength(3);
    expect(logger.info).toHaveBeenCalledWith(expect.any(String), "Prepare to get photo list from shared album 'Family'", expect.objectContaining({ driveId: "owner", albumId: "album1" }));
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("Unable to load shared album"), expect.objectContaining({ driveId: "owner", albumId: "broken", elapsedMs: expect.any(Number) }));
    const filter = api.getImageFromSharedAlbum.mock.calls[0][1];
    expect(filter({ mimeType: "application/pdf", mediaMetadata: {} })).toBe(false);
  });

  it("clears stale indexed photos when all shared sources lose access", async () => {
    helper.localPhotoList = [photo];
    helper.selectedSharedAlbums = [album];
    api.getImageFromSharedAlbum.mockRejectedValueOnce(new Error("Access revoked"));
    await helper.getImageList();
    expect(helper.localPhotoList).toEqual([]);
  });

  it("discards stale cached photos when the only sharing link stops resolving", async () => {
    helper.localPhotoList = [structuredClone(photo)];
    helper.saveAlbumListCache = jest.fn();
    helper.savePhotoListCache = jest.fn();
    api.resolveSharedAlbum.mockRejectedValueOnce(new Error("Access revoked"));
    expect(await helper.scanJob()).toBe(false);
    expect(helper.localPhotoList).toEqual([]);
    expect(helper.savePhotoListCache).toHaveBeenCalled();
  });

  it("identifies the shared source in existing pipeline telemetry even on photo failure", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const append = jest.spyOn(fs, "appendFileSync").mockImplementation(() => {});
    const mkdir = jest.spyOn(fs, "mkdirSync").mockImplementation(() => {});
    try {
      helper.localPhotoList = [{ ...photo, filename: "family.jpg", _albumTitle: "Family" }];
      expect(await helper.prepareShowPhoto({ photoId: photo.id })).toBe(false);
      const line = log.mock.calls.find(args => String(args[0]).includes("PIPELINE_TELEMETRY"))[0];
      const record = JSON.parse(line.slice(line.indexOf(": {") + 2));
      expect(record).toMatchObject({
        outcome: "error", photoId: "owner:photo",
        source: { type: "sharedAlbum", name: "Family", id: "owner:album1", driveId: "owner", itemId: "photo" },
        stages: expect.arrayContaining([expect.objectContaining({ stage: "error" })])
      });
      expect(line).not.toContain("1drv.ms");
    } finally {
      log.mockRestore(); append.mockRestore(); mkdir.mockRestore();
    }
  });

  it("loads shared source and photo caches on startup", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "onedrive-shared-test-"));
    try {
      helper.CACHE_SHARED_ALBUMS_PATH = path.join(temp, "shared.json");
      helper.CACHE_PHOTOLIST_PATH = path.join(temp, "photos.json");
      fs.writeFileSync(helper.CACHE_SHARED_ALBUMS_PATH, JSON.stringify([album]));
      fs.writeFileSync(helper.CACHE_PHOTOLIST_PATH, JSON.stringify([photo]));
      helper.readCacheConfig = jest.fn(async key => key === "CACHE_HASH" ? "hash" : ["CACHE_SHARED_ALBUMS_PATH", "CACHE_PHOTOLIST_PATH"].includes(key) ? new Date().toISOString() : null);
      expect(await helper.loadCache()).toBe(true);
      expect(helper.selectedSharedAlbums).toEqual([album]);
      expect(logger.info).toHaveBeenCalledWith(expect.any(String), "Loaded shared album cache", { count: 1 });
      expect(helper.localPhotoList[0]).toMatchObject(photo);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
