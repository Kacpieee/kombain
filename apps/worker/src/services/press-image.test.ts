import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  ALLOWED_PRESS_MIME_TYPES,
  MAX_PRESS_IMAGE_BYTES,
  PRESS_IMAGE_LIMIT_INPUT_PIXELS,
  PRESS_IMAGE_MAX_ASPECT_RATIO,
  PRESS_IMAGE_MAX_REDIRECTS,
  PRESS_IMAGE_MAX_WIDTH,
  PRESS_IMAGE_MIN_ASPECT_RATIO,
  PRESS_IMAGE_MIN_HEIGHT,
  PRESS_IMAGE_MIN_WIDTH,
  PRESS_IMAGE_TIMEOUT_MS,
  fetchExternalImageBuffer,
  isPrivateOrReservedIp,
  optimizePressImageWebp,
  validatePressImageUrl,
} from "./press-image.js";
import type { DnsLookupFn } from "./press-image.js";

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

function makeSolidBuffer(width: number, height: number, channels: 3 | 4 = 3): Buffer {
  const buf = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      buf[idx] = (x * 255) / width;
      buf[idx + 1] = (y * 255) / height;
      buf[idx + 2] = 90;
      if (channels === 4) {
        buf[idx + 3] = x < width / 2 ? 128 : 255;
      }
    }
  }
  return buf;
}

function makeNoisyBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(width * height * 3);
  let state = 0x12345678;
  for (let i = 0; i < buf.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

describe("press-image — stałe bezpieczeństwa i jakości", () => {
  it("eksportuje twarde limity 25 MB / 15 s / 3 redirecty / 50M px / 800×450..1200 / ratio 1.1..2.6", () => {
    expect(MAX_PRESS_IMAGE_BYTES).toBe(25 * 1024 * 1024);
    expect(PRESS_IMAGE_TIMEOUT_MS).toBe(15_000);
    expect(PRESS_IMAGE_MAX_REDIRECTS).toBe(3);
    expect(PRESS_IMAGE_LIMIT_INPUT_PIXELS).toBe(50_000_000);
    expect(PRESS_IMAGE_MIN_WIDTH).toBe(800);
    expect(PRESS_IMAGE_MIN_HEIGHT).toBe(450);
    expect(PRESS_IMAGE_MAX_WIDTH).toBe(1200);
    expect(PRESS_IMAGE_MIN_ASPECT_RATIO).toBe(1.1);
    expect(PRESS_IMAGE_MAX_ASPECT_RATIO).toBe(2.6);
    expect([...ALLOWED_PRESS_MIME_TYPES].sort()).toEqual([
      "image/avif",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);
  });
});

describe("isPrivateOrReservedIp", () => {
  it("blokuje wszystkie niepubliczne i zarezerwowane zakresy IPv4 i IPv6 (fail-closed)", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.18.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.0.1",
      "192.168.1.42",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.10",
      "203.0.113.5",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:172.18.0.1",
      "::ffff:ac12:0001",
      "::ffff:169.254.169.254",
      "",
      "not-an-ip",
      "999.0.0.1",
      "127.000.000.001",
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `powinno zablokować ${ip}`).toBe(true);
    }
  });

  it("przepuszcza publiczne adresy IPv4, IPv6 i publiczne IPv4-mapped IPv6", () => {
    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "::ffff:93.184.216.34",
      "::ffff:5db8:d822",
    ];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `powinno przepuścić ${ip}`).toBe(false);
    }
  });
});

describe("validatePressImageUrl — SSRF i DNS", () => {
  it("akceptuje poprawny URL https z publicznym DNS i opcjonalnym portem 443", async () => {
    const url = await validatePressImageUrl("https://press.example.com:443/media/tractor.jpg", {
      lookup: PUBLIC_DNS,
    });
    expect(url.hostname).toBe("press.example.com");
  });

  it("odrzuca http:, port :8080, credentials, localhost i prywatne literalne IP", async () => {
    const invalid = [
      "http://press.example.com/a.jpg",
      "ftp://press.example.com/a.jpg",
      "https://press.example.com:8080/a.jpg",
      "https://user:pass@press.example.com/a.jpg",
      "https://user@press.example.com/a.jpg",
      "https://localhost/a.jpg",
      "https://127.0.0.1/a.jpg",
      "https://172.18.0.1/a.jpg",
      "https://[::1]/a.jpg",
      "https://[::ffff:127.0.0.1]/a.jpg",
      "https://[::ffff:7f00:1]/a.jpg",
    ];
    for (const raw of invalid) {
      await expect(validatePressImageUrl(raw, { lookup: PUBLIC_DNS }), raw).rejects.toThrow();
    }
  });

  it("odrzuca host rozwiązujący się na prywatny IP (także wśród wielu rekordów) lub brak rekordów DNS", async () => {
    await expect(
      validatePressImageUrl("https://rebind.example.com/a.jpg", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "172.18.0.1", family: 4 },
        ],
      })
    ).rejects.toThrow(/SSRF/);

    await expect(
      validatePressImageUrl("https://empty.example.com/a.jpg", {
        lookup: async () => [],
      })
    ).rejects.toThrow(/Brak rekordów DNS/);
  });
});

describe("fetchExternalImageBuffer — streaming, redirecty, nagłówki, timeout", () => {
  it("pobiera poprawny obraz po maks. 3 przekierowaniach z ponowną walidacją każdego Location", async () => {
    const payload = await sharp(makeSolidBuffer(900, 600), { raw: { width: 900, height: 600, channels: 3 } })
      .jpeg()
      .toBuffer();
    const visited: string[] = [];
    const lookup = vi.fn(PUBLIC_DNS);

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      visited.push(url);
      if (url === "https://press.example.com/start") {
        return new Response(null, { status: 302, headers: { location: "/hop1" } });
      }
      if (url === "https://press.example.com/hop1") {
        return new Response(null, { status: 301, headers: { location: "https://cdn.example.com/hop2" } });
      }
      if (url === "https://cdn.example.com/hop2") {
        return new Response(null, { status: 307, headers: { location: "https://cdn.example.com/final.jpg" } });
      }
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-type": "image/jpeg; charset=binary" },
      });
    }) as unknown as typeof fetch;

    const buffer = await fetchExternalImageBuffer("https://press.example.com/start", { fetchImpl, lookup });
    expect(buffer.equals(payload)).toBe(true);
    expect(visited).toHaveLength(4);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("odrzuca redirect 302 na prywatny IP, downgrade do http: oraz >3 redirecty", async () => {
    const fetchToPrivate = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret.jpg" } })
    ) as unknown as typeof fetch;
    await expect(
      fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl: fetchToPrivate, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/SSRF/);
    expect(fetchToPrivate).toHaveBeenCalledTimes(1);

    const fetchDowngrade = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "http://press.example.com/plain.jpg" } })
    ) as unknown as typeof fetch;
    await expect(
      fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl: fetchDowngrade, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/https:/);

    const fetchLoop = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "https://press.example.com/next" } })
    ) as unknown as typeof fetch;
    await expect(
      fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl: fetchLoop, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/Za dużo przekierowań/);
    expect(fetchLoop).toHaveBeenCalledTimes(4);
  });

  it("odrzuca HTTP 403, HTTP 404, AbortError timeout i niedozwolony Content-Type", async () => {
    for (const status of [403, 404, 500]) {
      const fetchImpl = vi.fn(async () => new Response("err", { status })) as unknown as typeof fetch;
      await expect(
        fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl, lookup: PUBLIC_DNS })
      ).rejects.toThrow(new RegExp(`HTTP ${status}`));
    }

    const fetchAbort = vi.fn(async () => {
      throw new DOMException("The operation was aborted", "AbortError");
    }) as unknown as typeof fetch;
    await expect(
      fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl: fetchAbort, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/Timeout pobierania obrazu/);

    for (const ct of ["text/html; charset=utf-8", "image/svg+xml", "image/gif", "image/x-icon", ""]) {
      const headers: Record<string, string> = ct ? { "content-type": ct } : {};
      const fetchImpl = vi.fn(async () => new Response("data", { status: 200, headers })) as unknown as typeof fetch;
      await expect(
        fetchExternalImageBuffer("https://press.example.com/a.jpg", { fetchImpl, lookup: PUBLIC_DNS }),
        ct || "(brak)"
      ).rejects.toThrow(/Niedozwolony Content-Type/);
    }
  });

  it("przerywa stream > 25 MB przez reader.cancel() nawet przy braku/przekłamanym Content-Length", async () => {
    const cancelSpy = vi.fn();
    let emitted = 0;
    const chunkSize = 1024 * 1024; // 1 MB na chunk
    let abortedSignal = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1;
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        abortedSignal = true;
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          // Celowo przekłamany nagłówek mniejszy niż rzeczywisty stream
          "content-length": "1024",
        },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchExternalImageBuffer("https://press.example.com/huge.jpg", { fetchImpl, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/przekracza maksymalny rozmiar/);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(abortedSignal).toBe(true);
    // Zatrzymany natychmiast po przekroczeniu 25 MB (26. chunk), nie pobiera w nieskończoność
    expect(emitted).toBeLessThanOrEqual(27);
  });

  it("szybko odrzuca po samym nagłówku Content-Length > 25 MB bez czytania body", async () => {
    const pullSpy = vi.fn();
    const cancelSpy = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pullSpy();
          controller.enqueue(new Uint8Array(10));
        },
        cancel() {
          cancelSpy();
        },
      },
      { highWaterMark: 0 }
    );
    const fetchImpl = vi.fn(async () =>
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "content-length": String(MAX_PRESS_IMAGE_BYTES + 1),
        },
      })
    ) as unknown as typeof fetch;

    await expect(
      fetchExternalImageBuffer("https://press.example.com/huge-header.jpg", { fetchImpl, lookup: PUBLIC_DNS })
    ).rejects.toThrow(/Content-Length/);
    expect(pullSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe("optimizePressImageWebp — optymalizacja sharp w RAM", () => {
  it("1920×1080 JPEG z EXIF → usuwa EXIF, skaluje do 1200×675 WebP i zwraca unikalny contentHash8", async () => {
    const jpegWithExif = await sharp(makeSolidBuffer(1920, 1080), {
      raw: { width: 1920, height: 1080, channels: 3 },
    })
      .withExif({ IFD0: { Make: "Canon", Copyright: "OEM Press Kit" } })
      .jpeg({ quality: 92 })
      .toBuffer();

    const beforeMeta = await sharp(jpegWithExif).metadata();
    expect(beforeMeta.exif).toBeDefined();

    const result = await optimizePressImageWebp(jpegWithExif);
    const outMeta = await sharp(result.buffer).metadata();

    expect(outMeta.format).toBe("webp");
    expect(result.width).toBe(1200);
    expect(result.height).toBe(675);
    expect(outMeta.width).toBe(1200);
    expect(outMeta.height).toBe(675);
    expect(outMeta.exif).toBeUndefined();
    expect(outMeta.iptc).toBeUndefined();
    expect(outMeta.xmp).toBeUndefined();
    expect(result.bytes).toBe(result.buffer.byteLength);
    expect(result.contentHash8).toMatch(/^[0-9a-f]{8}$/);
    expect(result.quality).toBe(80);
  });

  it("mniejszy obraz poziomy (960×640) → zachowuje wymiary bez upscalingu", async () => {
    const png = await sharp(makeSolidBuffer(960, 640), {
      raw: { width: 960, height: 640, channels: 3 },
    })
      .png()
      .toBuffer();

    const result = await optimizePressImageWebp(png);
    expect(result.width).toBe(960);
    expect(result.height).toBe(640);
  });

  it("PNG z kanałem alfa (RGBA) → spłaszcza na białe tło (flatten) + srgb → nieprzezroczysty WebP", async () => {
    const rgbaPng = await sharp(makeSolidBuffer(1200, 700, 4), {
      raw: { width: 1200, height: 700, channels: 4 },
    })
      .png()
      .toBuffer();

    const inMeta = await sharp(rgbaPng).metadata();
    expect(inMeta.hasAlpha).toBe(true);

    const result = await optimizePressImageWebp(rgbaPng);
    const outMeta = await sharp(result.buffer).metadata();

    expect(outMeta.format).toBe("webp");
    expect(outMeta.hasAlpha).toBe(false);
    expect(outMeta.space).toBe("srgb");
  });

  it("uwzględnia orientację EXIF 6: pionowy po obrocie → odrzucony, poziomy po obrocie → zaakceptowany", async () => {
    // 1600×900 z orientation=6 po obrocie staje się 900×1600 (pionowe → odrzucone)
    const rotatedPortrait = await sharp(makeSolidBuffer(1600, 900), {
      raw: { width: 1600, height: 900, channels: 3 },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    await expect(optimizePressImageWebp(rotatedPortrait)).rejects.toThrow(/proporcje/i);

    // 900×1600 z orientation=6 po obrocie staje się 1600×900 (poziome → zaakceptowane, 1200×675)
    const rotatedLandscape = await sharp(makeSolidBuffer(900, 1600), {
      raw: { width: 900, height: 1600, channels: 3 },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const result = await optimizePressImageWebp(rotatedLandscape);
    expect(result.width).toBe(1200);
    expect(result.height).toBe(675);
  });

  it("duży plik > 4 MB (press kit PNG) → akceptowany w limicie 25 MB, przeskalowany <= 1200 px, bez EXIF i adaptacyjna jakość", async () => {
    // 1) Duży, gładki nieskompresowany PNG (> 4 MB) → WebP <= 150 KB
    const largePhotoPng = await sharp(makeSolidBuffer(1600, 900), {
      raw: { width: 1600, height: 900, channels: 3 },
    })
      .withExif({ IFD0: { Make: "Nikon" } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    expect(largePhotoPng.byteLength).toBeGreaterThan(4 * 1024 * 1024);
    expect(largePhotoPng.byteLength).toBeLessThan(MAX_PRESS_IMAGE_BYTES);

    const photoOut = await optimizePressImageWebp(largePhotoPng);
    const photoMeta = await sharp(photoOut.buffer).metadata();
    expect(photoOut.width).toBe(1200);
    expect(photoOut.height).toBe(675);
    expect(photoOut.bytes).toBeLessThanOrEqual(150 * 1024);
    expect(photoMeta.exif).toBeUndefined();

    // 2) Duży szumowy PNG (> 4.5 MB) → uruchamia adaptacyjne zejście jakości (q80 → q72 → q64)
    const noisyPng = await sharp(makeNoisyBuffer(1600, 1000), {
      raw: { width: 1600, height: 1000, channels: 3 },
    })
      .png({ compressionLevel: 1 })
      .toBuffer();

    expect(noisyPng.byteLength).toBeGreaterThan(4 * 1024 * 1024);

    const noisyOut = await optimizePressImageWebp(noisyPng);
    const noisyMeta = await sharp(noisyOut.buffer).metadata();
    expect(noisyOut.width).toBe(1200);
    expect(noisyOut.height).toBe(750);
    expect(noisyOut.quality).toBeLessThan(80);
    expect(noisyMeta.exif).toBeUndefined();
  });

  it("odrzuca za małe obrazy, pionowe, zbyt wąskie banery i uszkodzony JPEG", async () => {
    const tooSmall = await sharp(makeSolidBuffer(300, 200), { raw: { width: 300, height: 200, channels: 3 } })
      .jpeg()
      .toBuffer();
    await expect(optimizePressImageWebp(tooSmall)).rejects.toThrow(/rozdzielczość/i);

    const portrait = await sharp(makeSolidBuffer(900, 1200), { raw: { width: 900, height: 1200, channels: 3 } })
      .jpeg()
      .toBuffer();
    await expect(optimizePressImageWebp(portrait)).rejects.toThrow(/proporcje/i);

    const banner = await sharp(makeSolidBuffer(1200, 300), { raw: { width: 1200, height: 300, channels: 3 } })
      .jpeg()
      .toBuffer();
    await expect(optimizePressImageWebp(banner)).rejects.toThrow(/rozdzielczość|proporcje/i);

    const wideBanner = await sharp(makeSolidBuffer(1600, 500), { raw: { width: 1600, height: 500, channels: 3 } })
      .jpeg()
      .toBuffer();
    await expect(optimizePressImageWebp(wideBanner)).rejects.toThrow(/proporcje/i);

    const corruptedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    await expect(optimizePressImageWebp(corruptedJpeg)).rejects.toThrow();
  });
});
