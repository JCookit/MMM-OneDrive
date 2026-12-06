const { describe, it, expect, beforeEach, jest } = require("@jest/globals");
const OneDrivePhotos = require("./OneDrivePhotos");
const logger = require("./tests/logger.mock");
jest.mock("./sleep", () => jest.fn(async () => {}));

const album = { id: "album1", driveId: "owner", key: "owner:album1", name: "Family" };
const metadata = { id: "album1", name: "Original title", parentReference: { driveId: "owner" }, bundle: { album: {} } };
const image = (id, driveId) => ({ id, name: `${id}.jpg`, file: { mimeType: "image/jpeg" }, image: { width: 800, height: 600 }, fileSystemInfo: {}, ...(driveId ? { parentReference: { driveId } } : {}), "@microsoft.graph.downloadUrl": `https://images/${id}` });

describe("shared album Graph access", () => {
  let photos;
  beforeEach(() => {
    jest.clearAllMocks();
    photos = new OneDrivePhotos({ config: { sharedAlbums: [{ shareUrl: "https://1drv.ms/a/example" }] } });
    jest.spyOn(photos, "onAuthReady").mockResolvedValue();
    jest.spyOn(photos, "request");
  });

  it("uses existing scopes unless shared albums are configured", () => {
    expect(photos.getAuthScopes()).toEqual(expect.arrayContaining(["Files.ReadWrite", "Files.Read.All"]));
    const plain = new OneDrivePhotos({ config: {} });
    expect(plain.getAuthScopes()).toEqual(["User.Read", "Files.Read", "offline_access"]);
  });

  it("resolves an invite link and optional label without caching the link", async () => {
    const shareUrl = "https://1drv.ms/a/example?authkey=private";
    photos.request.mockResolvedValueOnce(metadata);
    const result = await photos.resolveSharedAlbum({ shareUrl, name: "Family" });
    expect(result).toEqual(album);
    const token = "u!" + Buffer.from(shareUrl).toString("base64url");
    expect(photos.request).toHaveBeenCalledWith("resolveSharedAlbum", `https://graph.microsoft.com/v1.0/shares/${token}/driveItem`);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("uses remote owner IDs and retrieves missing bundle metadata", async () => {
    photos.request.mockResolvedValueOnce({ remoteItem: { id: "album1", parentReference: { driveId: "owner" } } }).mockResolvedValueOnce(metadata);
    expect(await photos.resolveSharedAlbum({ shareUrl: "https://onedrive.live.com/?id=example" })).toEqual({ ...album, name: "Original title" });
    expect(photos.request.mock.calls[1][1]).toBe("https://graph.microsoft.com/v1.0/drives/owner/bundles/album1");
  });

  it.each([null, {}, { shareUrl: "invalid" }, { shareUrl: "http://1drv.ms/a/test" }, { shareUrl: "https://example.com/album" }, { shareUrl: "https://1drv.ms/a/test", name: 42 }])("rejects invalid configuration before authenticating: %j", async entry => {
    await expect(photos.resolveSharedAlbum(entry)).rejects.toThrow();
    expect(photos.onAuthReady).not.toHaveBeenCalled();
  });

  it("rejects a folder link rather than treating it as an album", async () => {
    photos.request.mockResolvedValue({ id: "folder", parentReference: { driveId: "owner" }, bundle: {}, folder: {} });
    await expect(photos.resolveSharedAlbum({ shareUrl: "https://1drv.ms/f/test" })).rejects.toThrow("photo album");
  });

  it("reports access failure without exposing the invite link", async () => {
    photos.request.mockRejectedValue({ statusCode: 403, message: "https://1drv.ms/a/private" });
    await expect(photos.resolveSharedAlbum({ shareUrl: "https://1drv.ms/a/private" })).rejects.toThrow("Cannot access shared album (403)");
    await expect(photos.resolveSharedAlbum({ shareUrl: "https://1drv.ms/a/private" })).rejects.not.toThrow("private");
  });

  it("paginates, filters, and preserves owner IDs for images missing parentReference", async () => {
    photos.request.mockResolvedValueOnce({ value: [image("same", "owner")], "@odata.nextLink": "https://graph.microsoft.com/v1.0/next" })
      .mockResolvedValueOnce({ value: [image("other"), { id: "doc", name: "file.pdf", file: { mimeType: "application/pdf" } }] });
    const result = await photos.getImageFromSharedAlbum(album, p => p.mimeType.startsWith("image/"));
    expect(result.map(p => p.id)).toEqual(["owner:same", "owner:other"]);
    expect(result[1]).toMatchObject({ _driveItemId: "other", _sharedAlbumKey: album.key, _albumTitle: "Family", parentReference: { driveId: "owner" } });
    expect(photos.request.mock.calls[0][1]).toBe("https://graph.microsoft.com/v1.0/drives/owner/items/album1/children?$top=1000");
    expect(photos.request.mock.calls[1][1]).toBe("https://graph.microsoft.com/v1.0/next");
    expect(logger.info).toHaveBeenCalledWith("[ONEDRIVE:CORE]", "Shared album page indexed", expect.objectContaining({
      albumId: "album1", driveId: "owner", page: 2, receivedCount: 2,
      acceptedCount: 1, skippedCount: 1, totalAcceptedCount: 2, hasNextPage: false,
      elapsedMs: expect.any(Number)
    }));
  });

  it("does not collide when two drives use the same photo ID", async () => {
    photos.request.mockResolvedValue({ value: [image("same")] });
    const a = await photos.getImageFromSharedAlbum(album);
    const b = await photos.getImageFromSharedAlbum({ ...album, driveId: "other", key: "other:album1" });
    expect(a[0].id).not.toBe(b[0].id);
  });

  it("refreshes a cached shared photo using its owning drive and original item ID", async () => {
    const cached = JSON.parse(JSON.stringify({ id: "owner:photo", _driveItemId: "photo", parentReference: { driveId: "owner" } }));
    photos.request.mockResolvedValueOnce({ "@microsoft.graph.downloadUrl": "new-url" });
    expect(await photos.refreshItem(cached)).toMatchObject({ baseUrl: "new-url" });
    expect(photos.request).toHaveBeenCalledWith("refreshItem", "https://graph.microsoft.com/v1.0/drives/owner/items/photo", "get");
    photos.request.mockResolvedValueOnce({ responses: [{ id: "0", status: 200, body: { "@microsoft.graph.downloadUrl": "batch-url" } }] });
    expect(await photos.batchRequestRefresh([cached])).toEqual([expect.objectContaining({ id: "owner:photo", baseUrl: "batch-url" })]);
    expect(photos.request.mock.calls[1][3].requests[0].url).toBe("/drives/owner/items/photo");
  });

  it("uses original photo ID for the drive-specific thumbnail fallback", async () => {
    jest.spyOn(photos, "requestRaw").mockResolvedValue({});
    jest.spyOn(photos, "parseThumbnailResponse").mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ url: "thumbnail" });
    expect(await photos.getItemThumbnail({ id: "owner:photo", _driveItemId: "photo", parentReference: { driveId: "owner" } }, "large")).toEqual({ url: "thumbnail" });
    expect(photos.requestRaw.mock.calls[5][1]).toBe("https://graph.microsoft.com/v1.0/drives/owner/items/photo/thumbnails/0/large");
  });

  it("keeps regular folder indexing working", async () => {
    photos.request.mockResolvedValueOnce({ value: [image("own", "mine")] });
    expect(await photos.getImageFromFolder("folder")).toEqual([expect.objectContaining({ id: "own", parentReference: { driveId: "mine" } })]);
  });

  it("redacts encoded sharing links in request logs", async () => {
    photos.request.mockRestore();
    await expect(photos.request("resolveSharedAlbum", "https://graph.microsoft.com/v1.0/shares/u!secret/driveItem")).rejects.toThrow();
    const logs = JSON.stringify([logger.debug.mock.calls, logger.error.mock.calls]);
    expect(logs).toContain("[redacted]");
    expect(logs).not.toContain("u!secret");
  });
});
