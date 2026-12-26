export async function checkBrand(page) {
  const mark = page.getByText("Deploy Manager", { exact: true }).locator('img[alt=""]');
  await mark.waitFor({ state: "visible" });
  await mark.evaluate(async image => {
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 360;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0, 360, 360);
    // Sample the dashboard's centreline in 36-unit viewBox coordinates.
    for (const [y, rgba] of [
      [10, [22, 104, 78, 255]], [21, [0, 0, 0, 0]],
      [24, [56, 167, 128, 255]], [27, [0, 0, 0, 0]],
      [30, [19, 92, 73, 255]],
    ]) {
      const pixel = ctx.getImageData(180, y * 10, 1, 1).data;
      if (pixel.some((value, i) => value !== rgba[i]))
        throw new Error(`Unexpected brand color at y=${y}: ${pixel}`);
    }
  });
}

export async function checkFavicons(page) {
  const response = await page.request.get(new URL("/favicon.ico", page.url()).href);
  if (!response.ok()) throw new Error(`ICO returned ${response.status()}`);
  await page.evaluate(async bytes => {
    const svg = new Image();
    svg.src = "/favicon.svg";
    await svg.decode();
    const ico = new DataView(Uint8Array.from(bytes).buffer);
    const word = offset => ico.getUint16(offset, true);
    if (word(2) !== 1 || word(4) !== 3) throw new Error("Expected a three-frame ICO");
    for (const [i, size] of [16, 32, 48].entries()) {
      const entry = 6 + 16 * i;
      const start = ico.getUint32(entry + 12, true);
      const length = ico.getUint32(entry + 8, true);
      const frame = await createImageBitmap(new Blob([ico.buffer.slice(start, start + length)]));
      if (frame.width !== size || frame.height !== size || ico.getUint8(entry) !== size)
        throw new Error(`Missing ${size}px favicon`);
      const raster = image => {
        const ctx = new OffscreenCanvas(size, size).getContext("2d");
        ctx.drawImage(image, 0, 0, size, size);
        return ctx.getImageData(0, 0, size, size).data;
      };
      const expected = raster(svg);
      const actual = raster(frame);
      for (let j = 0; j < actual.length; j++) {
        // Ignore unpremultiplication noise in nearly transparent edge pixels.
        if (j % 4 !== 3 && actual[j - j % 4 + 3] <= 32) continue;
        if (Math.abs(actual[j] - expected[j]) > 12)
          throw new Error(`${size}px ICO differs from SVG at pixel ${Math.floor(j / 4)}`);
      }
    }
  }, Array.from(await response.body()));
}
