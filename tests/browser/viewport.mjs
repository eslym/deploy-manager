export async function assertFitsViewport(page, label, element) {
  await assertTextContrast(page, label);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  const clipped = element && await element.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.scrollWidth > node.clientWidth || rect.left < 0 || rect.right > innerWidth;
  });
  if (overflow || clipped) throw new Error(`${label} overflows at ${page.viewportSize().width}px`);
}

// Composite CSS colors on the app's flat surfaces. Never report text content
// (it can include credentials or webhook secrets).
async function assertTextContrast(page, label) {
  const failure = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    function paint(color, opacity = 1) {
      ctx.globalAlpha = opacity;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    }
    function luminance() {
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    for (const node of document.querySelectorAll("body *")) {
      if (node.closest(":disabled, svg, option") ||
          !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      const placeholder = node.matches(":placeholder-shown");
      if (node.matches("input, textarea")) {
        if (!placeholder && (!node.value || node.matches('[type="checkbox"], [type="radio"]'))) continue;
      } else if (!node.matches("select") &&
          !Array.from(node.childNodes).some(child => child.nodeType === Node.TEXT_NODE && child.data.trim())) continue;
      const style = getComputedStyle(node, placeholder ? "::placeholder" : null);
      const layers = [];
      for (let surface = node; surface; surface = surface.parentElement)
        layers.push(getComputedStyle(surface).backgroundColor);
      paint("white");
      for (const color of layers.reverse()) paint(color);
      const background = luminance();
      paint(style.color, Number(style.opacity));
      const [low, high] = [luminance(), background].sort((a, b) => a - b);
      const ratio = (high + 0.05) / (low + 0.05);
      const large = parseFloat(style.fontSize) >= (Number(style.fontWeight) >= 700 ? 18.67 : 24);
      if (ratio < (large ? 3 : 4.5))
        return `${node.tagName}${placeholder ? "::placeholder" : ""} ${style.color} on ${layers.join(" / ")}: ${ratio.toFixed(3)}:1`;
    }
  });
  if (failure) throw new Error(`${label} low contrast: ${failure}`);
}
