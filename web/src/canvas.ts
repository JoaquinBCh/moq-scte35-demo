// The Player facade appends a <canvas> with no size, so it stays at the
// default 300x150, and its renderer draws each frame at canvas.width x
// canvas.height: the 1280x720 frames came out blurred and squeezed to 2:1.
// Every flow publishes 1280x720 (scripts/env.sh), so the backing store is
// sized to that, as the stock moq-playa example does from the catalog.
export const VIDEO_WIDTH = 1280;
export const VIDEO_HEIGHT = 720;

export function sizeCanvas(container: HTMLElement): void {
  for (const canvas of container.querySelectorAll('canvas')) {
    canvas.width = VIDEO_WIDTH;
    canvas.height = VIDEO_HEIGHT;
  }
}
