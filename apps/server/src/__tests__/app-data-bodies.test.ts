import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAppDataBucket } from "../app-data/app-data-bodies";
import { createMediaBlob, type MediaBlobStore } from "../media/media-blob";
import { objectId } from "./app-data-rows";
import { FakeS3 } from "./fake-s3";
import { testConfig } from "./test-config";

/** The bucket cold saves go to, through the real AWS SDK against {@link FakeS3}. */
describe("createAppDataBucket", () => {
  const s3 = new FakeS3();
  let endpoint = "";
  beforeAll(async () => {
    endpoint = await s3.start();
  });
  afterAll(() => s3.close());
  beforeEach(() => s3.reset());

  const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    BEACON_MEDIA_BACKEND: "s3",
    BEACON_MEDIA_S3_ENDPOINT: endpoint,
    BEACON_MEDIA_S3_REGION: "auto",
    BEACON_MEDIA_S3_BUCKET: "media",
    BEACON_MEDIA_S3_ACCESS_KEY_ID: "key",
    BEACON_MEDIA_S3_SECRET_ACCESS_KEY: "secret",
    BEACON_MEDIA_S3_FORCE_PATH_STYLE: "true",
    BEACON_MEDIA_S3_PREFIX: "kites/",
    BEACON_MEDIA_CDN_URL: "https://cdn.example.com",
    ...over,
  });
  const listed = async (store: MediaBlobStore): Promise<string[]> => {
    const ids: string[] = [];
    for await (const { hash } of store.list()) ids.push(hash);
    return ids;
  };

  it("is none when media is kept in a folder, which a container may lose", () => {
    expect(createAppDataBucket(testConfig())).toBeNull();
    expect(createAppDataBucket(testConfig({ BEACON_MEDIA: "true" }))).toBeNull();
  });

  it("keeps saves beside the media and out of every cache, and neither lists the other's", async () => {
    const config = testConfig(env());
    const [saves, media] = [createAppDataBucket(config)!, createMediaBlob(config)];
    const [save, image] = [objectId("save"), objectId("image")];
    const body = randomBytes(64);
    await saves.put(save, body, "application/octet-stream");
    await media.put(image, randomBytes(32), "image/png");

    const key = `kites/appdata/sa/${save}`;
    expect([...s3.objects.keys()].sort()).toEqual([key, `kites/im/${image}`].sort());
    expect(s3.objects.get(key)).toMatchObject({
      contentType: "application/octet-stream",
      cacheControl: "private, no-store",
    });
    expect(await listed(saves)).toEqual([save]);
    expect(await listed(media)).toEqual([image]);
    // Streamed by this server, where media would redirect to the CDN.
    const at = await saves.locate(save);
    expect(at?.kind).toBe("stream");
    if (at?.kind === "stream") at.stream.destroy();

    await saves.delete(save);
    expect([...s3.objects.keys()]).toEqual([`kites/im/${image}`]);
    await saves.close?.();
    await media.close?.();
  });
});
