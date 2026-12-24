import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { imageSrc } from '../lib/attachments'
import { useBackLayer } from '../lib/back-layers'
import { useMediaQuery } from '../lib/panels'
import type { ImageAttachment } from '../lib/types'
import { SHEET_QUERY } from './Menu'

/** A row of image thumbnails; clicking one opens it full size. */
export function ImageStrip({ images, className }: { images: readonly ImageAttachment[]; className?: string }) {
  const [open, setOpen] = useState<number | undefined>()
  if (!images.length) return null
  const current = open === undefined ? undefined : images[open]
  return (
    <>
      <div className={`image-strip${className ? ` ${className}` : ''}`}>
        {images.map((image, index) => (
          <button
            key={`${index}-${image.data.length}`}
            type="button"
            className="image-thumb"
            onClick={() => setOpen(index)}
            aria-label={`Open ${image.name ?? `image ${index + 1}`}`}
          >
            <img src={imageSrc(image)} alt={image.name ?? `Image ${index + 1}`} loading="lazy" />
          </button>
        ))}
      </div>
      {current && <ImageViewer src={imageSrc(current)} name={current.name ?? 'Image'} onClose={() => setOpen(undefined)} />}
    </>
  )
}

/** One image at full size over the page; Escape or a click outside closes it. */
export function ImageViewer({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useBackLayer(true, () => closeRef.current(), useMediaQuery(SHEET_QUERY))
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeButton.current?.focus({ preventScroll: true })
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
      }
    }
    // Capture phase ensures an image opened over a dialog or voice band closes first.
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = overflow
      previous?.focus?.()
    }
  }, [])
  return createPortal(
    <div className="image-viewer" role="dialog" aria-modal="true" aria-label={name} onPointerDown={event => event.target === event.currentTarget && onClose()}>
      <img src={src} alt={name} />
      <button ref={closeButton} type="button" className="icon-button image-viewer-close" aria-label="Close" onClick={onClose}>
        <X size={14} />
      </button>
    </div>,
    document.body,
  )
}
