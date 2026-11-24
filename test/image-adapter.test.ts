import assert from 'node:assert/strict';
import test from 'node:test';

class FakeCanvas {
  static decodedPaths: string[] = [];
  width = 1;
  height = 1;
  written: Uint8ClampedArray | undefined;
  edits: string[] = [];

  createImage() {
    return {
      width: 80,
      height: 60,
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      set src(value: string) {
        FakeCanvas.decodedPaths.push(value);
        if (value === 'wxfile://no-decode-callback.jpg') return;
        assert.equal(value, 'wxfile://scan.jpg');
        queueMicrotask(() => this.onload?.());
      },
    };
  }

  getContext() {
    return {
      fillRect: () => undefined,
      drawImage: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      setTransform: () => { this.edits.push('rotate'); },
      translate: () => undefined,
      rotate: () => undefined,
      measureText: () => ({ width: 12 }),
      fillText: () => { this.edits.push('watermark'); },
      getImageData: (x: number, y: number, width: number, height: number) => {
        assert.deepEqual([x, y, width, height], [0, 0, this.width, this.height]);
        return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(245) };
      },
      createImageData: (width: number, height: number) => ({
        width, height, data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: ({ data }: { data: Uint8ClampedArray }) => {
        this.written = data;
        this.edits.push('pixels');
      },
    };
  }
}

test('keeps local rendering and JPG export available after Worker creation fails', async (t) => {
  let workerRequests = 0;
  const outputEdits: string[][] = [];
  const source = 'wxfile://scan.jpg';
  let finishImageInfo: (() => void) | undefined;
  let finishNativeExport: (() => void) | undefined;
  let finishFileWrite: (() => void) | undefined;
  let directJpeg: string | undefined;
  let nativeExports = 0;
  let holdNativeExport = false;
  let holdFileWrite = false;
  const filesWritten: { filePath: string; data: string; encoding: string }[] = [];
  const filesRemoved: string[] = [];
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      getImageInfo: ({ src, success }: { src: string; success: (value: object) => void }) => {
        const finish = () => success({ width: 80, height: 60, orientation: 'up' });
        if (src === 'wxfile://queued.jpg') finishImageInfo = finish;
        else {
          assert.equal(src, source);
          finish();
        }
      },
      createOffscreenCanvas: () => {
        const canvas = new FakeCanvas();
        if (directJpeg === undefined) return canvas;
        return Object.assign(canvas, { toDataURL: (type: string, quality: number) => {
          assert.equal(type, 'image/jpeg');
          assert.equal(quality, 0.9);
          assert.equal(canvas.written?.length, 30 * 40 * 4);
          return directJpeg;
        } });
      },
      createWorker: () => { workerRequests++; throw new Error('worker unavailable'); },
      canvasToTempFilePath: ({ canvas, fileType, quality, destWidth, destHeight, success }: {
        canvas: FakeCanvas; fileType: string; quality: number; destWidth: number; destHeight: number;
        success: (value: object) => void;
      }) => {
        nativeExports++;
        assert.equal(fileType, 'jpg');
        assert.equal(quality, 0.9);
        assert.deepEqual([destWidth, destHeight], [30, 40]);
        assert.equal(canvas.written?.length, 30 * 40 * 4);
        outputEdits.push(canvas.edits);
        if (holdNativeExport) finishNativeExport = () => success({ tempFilePath: 'wxfile://late.jpg' });
        else success({ tempFilePath: 'wxfile://result.jpg' });
      },
      env: { USER_DATA_PATH: 'wxfile://usr' },
      getFileSystemManager: () => ({
        writeFile: ({ filePath, data, encoding, success }: {
          filePath: string; data: string; encoding: string; success: () => void;
        }) => {
          filesWritten.push({ filePath, data, encoding });
          if (holdFileWrite) finishFileWrite = success;
          else success();
        },
        unlink: ({ filePath }: { filePath: string }) => { filesRemoved.push(filePath); },
      }),
    },
  });

  try {
    const { prepareImage, detectQuad, renderPage, decorateImage } = await import('../miniprogram/image/index');
    const image = await prepareImage({ imagePath: source });
    assert.deepEqual(image, { imagePath: source, width: 80, height: 60 });
    assert.deepEqual(await detectQuad(image), { corners: null, confidence: 0, cornerConfidences: [0, 0, 0, 0] });
    const request = {
      imagePath: image.imagePath,
      corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
      rotation: 90, denoise: false, mode: 'color', quality: 'export', maxDimension: 40, jpegQuality: 0.9,
    } satisfies Parameters<typeof renderPage>[0];
    const result = await renderPage(request);
    assert.deepEqual(result, { imagePath: 'wxfile://result.jpg', width: 30, height: 40 });
    const decorated = await decorateImage({
      imagePath: image.imagePath, rotation: 90, quality: 'export', maxDimension: 40, jpegQuality: 0.9,
      decorations: {
        mosaics: [{ x: 0, y: 0, width: 0.5, height: 0.5 }],
        watermarks: [{ kind: 'text', text: '现已编辑', layout: 'single', opacity: 0.3, size: 0.2, angle: 0 }],
      },
    });
    assert.deepEqual(decorated, { imagePath: 'wxfile://result.jpg', width: 30, height: 40 });
    assert.deepEqual(outputEdits, [['pixels'], ['rotate', 'pixels', 'watermark']]);
    assert.equal(workerRequests, 1);

    await t.test('writes offscreen JPEG bytes for both preview and export without using the canvas bridge', async () => {
      directJpeg = 'data:image/jpeg;base64,/9j/2Q==';
      try {
        const count = nativeExports;
        for (const quality of ['preview', 'export'] as const) {
          const saved = await renderPage({ ...request, quality });
          assert.match(saved.imagePath, /^wxfile:\/\/usr\/scan-image-.*\.jpg$/);
          assert.deepEqual(filesWritten[filesWritten.length - 1], {
            filePath: saved.imagePath, data: '/9j/2Q==', encoding: 'base64',
          });
        }
        assert.equal(nativeExports, count);
      } finally {
        directJpeg = undefined;
      }
    });

    await t.test('falls back to native JPEG export if the offscreen encoder returns PNG', async () => {
      directJpeg = 'data:image/png;base64,iVBORw0KGgo=';
      try {
        const writes = filesWritten.length;
        assert.deepEqual(await renderPage(request), result);
        assert.equal(filesWritten.length, writes);
      } finally {
        directJpeg = undefined;
      }
    });

    await t.test('falls back when the JPEG write stalls and cleans up the late write', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      directJpeg = 'data:image/jpeg;base64,/9j/2Q==';
      holdFileWrite = true;
      try {
        const saved = renderPage(request);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.ok(finishFileWrite);
        t.mock.timers.tick(8000);
        assert.deepEqual(await saved, result);
        finishFileWrite();
        assert.equal(filesRemoved[filesRemoved.length - 1], filesWritten[filesWritten.length - 1].filePath);
      } finally {
        directJpeg = undefined;
        holdFileWrite = false;
      }
    });

    await t.test('a stalled canvas export releases the queue and discards a late file', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      holdNativeExport = true;
      const failed = renderPage(request);
      const error = assert.rejects(failed, /导出 JPG 超时/);
      const next = renderPage(request);
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        assert.ok(finishNativeExport);
        holdNativeExport = false;
        t.mock.timers.tick(8000);
        await error;
        assert.deepEqual(await next, result);
        finishNativeExport();
        assert.equal(filesRemoved[filesRemoved.length - 1], 'wxfile://late.jpg');
      } finally {
        holdNativeExport = false;
      }
    });

    await t.test('a stalled render decoder releases the queue for the next image', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const failed = renderPage({ ...request, imagePath: 'wxfile://no-decode-callback.jpg' });
      const error = assert.rejects(failed, /读取图片超时/);
      const next = renderPage(request);
      await Promise.resolve();
      t.mock.timers.tick(8000);
      await error;
      assert.deepEqual(await next, result);
    });

    await t.test('detection times out when the image decoder never calls back', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const failed = detectQuad({ imagePath: 'wxfile://no-decode-callback.jpg' });
      await Promise.resolve();
      t.mock.timers.tick(3000);
      await assert.rejects(failed, /读取图片超时/);
      assert.equal((await detectQuad(image)).corners, null);
    });

    await t.test('detection times out while queued and skips stale work', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const held = prepareImage({ imagePath: 'wxfile://queued.jpg' });
      const failed = detectQuad({ imagePath: 'wxfile://never-read.jpg' });
      t.mock.timers.tick(10000);
      await assert.rejects(failed, /识别页边超时/);
      assert.ok(finishImageInfo);
      finishImageInfo();
      await held;
      assert.equal((await detectQuad(image)).corners, null);
      assert.ok(!FakeCanvas.decodedPaths.includes('wxfile://never-read.jpg'));
    });
  } finally {
    Reflect.deleteProperty(globalThis, 'wx');
  }
});
