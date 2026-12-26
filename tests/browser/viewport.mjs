export async function assertFitsViewport(page, label, element) {
  await assertTextContrast(page, label);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  const clipped = element && await element.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.scrollWidth > node.clientWidth || rect.left < 0 || rect.right > innerWidth;
  });
  if (overflow || clipped) throw new Error(`${label} overflows at ${page.viewportSize().width}px`);
}

// Check ordinary text on the app's solid surfaces. Never report text content
// (it can include credentials or webhook secrets).
async function assertTextContrast(page, label) {
  const failure = await page.evaluate(() => {
    function luminance(color) {
      const [r, g, b] = color.match(/\d+/g).map(channel => {
        const value = Number(channel) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    for (const node of document.querySelectorAll("body *")) {
      if (!Array.from(node.childNodes).some(child => child.nodeType === Node.TEXT_NODE && child.data.trim()) ||
          !node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
          node.closest(":disabled, svg")) continue;
      const style = getComputedStyle(node);
      let surface = node;
      while (surface && getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)")
        surface = surface.parentElement;
      if (!surface) continue;
      const background = getComputedStyle(surface).backgroundColor;
      if (![style.color, background].every(color => color.startsWith("rgb("))) continue;
      const [low, high] = [style.color, background].map(luminance).sort((a, b) => a - b);
      const ratio = (high + 0.05) / (low + 0.05);
      const large = parseFloat(style.fontSize) >= (Number(style.fontWeight) >= 700 ? 18.67 : 24);
      if (ratio < (large ? 3 : 4.5))
        return `${node.tagName} ${style.color} on ${background}: ${ratio.toFixed(3)}:1`;
    }
  });
  if (failure) throw new Error(`${label} low contrast: ${failure}`);
}
