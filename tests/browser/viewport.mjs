export async function assertFitsViewport(page, label, element) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  const clipped = element && await element.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.scrollWidth > node.clientWidth || rect.left < 0 || rect.right > innerWidth;
  });
  if (overflow || clipped) throw new Error(`${label} overflows at ${page.viewportSize().width}px`);
}
