import { fileName, type OfficeFile } from '../lib/office'
import { FileExt } from './FileExt'
import { useFileMenu } from './FileMenu'

export function OfficeFiles({ files, onOpen }: { files: readonly OfficeFile[]; onOpen?: ((path: string) => void) | undefined }) {
  const { show, menu } = useFileMenu()
  return (
    <div className="office-files">
      {menu}
      {files.map(file => {
        const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''
        return (
          <button key={file.path} type="button" className={`office-file kind-${file.kind}`} onClick={() => onOpen?.(file.path)} onContextMenu={event => show(event, file.path)} disabled={!onOpen} title={`Preview ${file.path}`}>
            <FileExt name={file.path} />
            <span className="office-file-text">
              <span className="office-file-name">{fileName(file.path)}</span>
              <span className="office-file-meta">{file.kind.toUpperCase()}{folder ? ` · ${folder}` : ''}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
