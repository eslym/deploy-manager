// Independent stroke-free dashboard reference, not the application's live favicon.
const dashboardMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
  <path fill="#135c49" d="M1 23 5.12 20.82 18 27.97 30.88 20.82 35 23 18 33Z"/>
  <path fill="#38a780" d="M1.75 17 5.4 14.97 18 21.97 30.6 14.97 34.25 17 18 26.03Z"/>
  <path fill="#16684e" d="M1.75 11 18 1.97 34.25 11 18 20.03Z"/>
</svg>`;

export async function checkBrand(page) {
  const mark = page.getByText("Deploy Manager", { exact: true }).locator('img[alt=""]');
  await mark.waitFor({ state: "visible" });
  const dashboard = new URL(page.url()).pathname.startsWith("/dashboard");
  const narrow = page.viewportSize().width === 320;
  // The dashboard compacts its lockup on mobile; standalone cards stay fixed.
  const [size, gap] = dashboard ? (narrow ? [29, 6] : [34, 10]) : [32, 12];
  const clip = await mark.evaluate(async (image, { size, gap }) => {
    await image.decode();
    await document.fonts.ready;
    const rect = image.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents([...image.parentNode.childNodes].find(node => node.textContent.includes("Deploy Manager")));
    const spacing = text.getBoundingClientRect().left - rect.right;
    if (rect.width !== size || rect.height !== size || Math.abs(spacing - gap) > 1)
      throw new Error(`Unexpected mark ${rect.width}×${rect.height}, gap ${spacing}px`);
    return { x: Math.floor(rect.x + scrollX) - 3, y: Math.floor(rect.y + scrollY) - 3, width: size + 7, height: size + 7 };
  }, { size, gap });
  // Compare every painted pixel, including CSS outlines outside the image box,
  // against the reference on the same themed background at the same scale.
  const actual = await page.screenshot({ clip });
  const url = new URL("/test-dashboard-mark.svg", page.url()).href;
  await page.route(url, route => route.fulfill({ contentType: "image/svg+xml", body: dashboardMark }), { times: 1 });
  const original = await mark.elementHandle();
  const reference = await original.evaluateHandle(async (image, { url, size }) => {
    const clean = new Image(size, size);
    clean.src = url;
    await clean.decode();
    clean.style.all = "initial";
    clean.style.width = clean.style.height = `${size}px`;
    image.replaceWith(clean);
    return clean;
  }, { url, size });
  try {
    if (!actual.equals(await page.screenshot({ clip })))
      throw new Error(`Rendered brand differs from dashboard artwork at ${page.viewportSize().width}px`);
  } finally {
    await reference.evaluate((clean, image) => clean.replaceWith(image), original);
  }
}

export async function checkFaviconLinks(page) {
  const icons = await page.locator('head link[rel~="icon"]').evaluateAll(links =>
    links.map(link => link.href));
  for (const path of ["/favicon.ico", "/favicon.svg"]) {
    if (!icons.includes(new URL(path, page.url()).href)) throw new Error(`Missing favicon link: ${path}`);
  }
}

export async function checkFavicons(page) {
  await checkFaviconLinks(page);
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
