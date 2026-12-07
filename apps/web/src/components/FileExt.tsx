/** A file's type as its extension in mono (plain.md: no file-type icons): "PDF", "XLSX", "MD". */
export function fileExtension(name: string): string | undefined {
  return /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase()
}

export function FileExt({ name, className }: { name: string; className?: string | undefined }) {
  const extension = fileExtension(name) ?? 'FILE'
  return <span className={`file-ext${className ? ` ${className}` : ''}`} aria-hidden>{extension}</span>
}
