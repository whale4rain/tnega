/**
 * Pixel work on window screenshots, with no native dependency: read and write
 * PNG, find the box that changed between two frames, crop it, and draw
 * numbered element marks. Every reader returns `undefined` on an image it does
 * not handle, so callers fall back to sending the original.
 */
export { decodePng, encodePng, type Bitmap } from './png.js'
export { boxArea, changedBox, crop, padBox, type PixelBox } from './pixels.js'
export { drawMarks, type Mark } from './marks.js'
