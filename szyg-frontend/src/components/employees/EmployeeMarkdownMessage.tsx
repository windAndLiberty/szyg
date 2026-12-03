import type { Element, ElementContent, Root, Text } from 'hast'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useI18n } from '@/lib/i18n'
import { bareMediaReference, DirectorAssetPreview, localAsset, type EmployeeAsset } from './DirectorMedia'

const linkClass = 'text-accent-ink underline underline-offset-2'

function linkLabel(node: Element): string {
  return node.children.map(child => child.type === 'text' ? child.value : child.type === 'element' ? linkLabel(child) : '').join('')
}

function rehypeEmployeeMedia() {
  return (tree: Root) => {
    const previews = new Map<string, EmployeeAsset>()
    function remember(asset: EmployeeAsset, label: string) {
      if (!previews.has(asset.url)) previews.set(asset.url, { ...asset, name: label || asset.name })
    }

    function linkBareMedia(node: Text): ElementContent[] {
      const parts: ElementContent[] = []
      let offset = 0
      for (const match of node.value.matchAll(bareMediaReference)) {
        const asset = localAsset(match[0])
        if (!asset) continue
        remember(asset, asset.name)
        parts.push({ type: 'text', value: node.value.slice(offset, match.index) })
        parts.push({ type: 'element', tagName: 'a', properties: { href: asset.url }, children: [{ type: 'text', value: asset.name }] })
        offset = match.index + match[0].length
      }
      if (!parts.length) return [node]
      parts.push({ type: 'text', value: node.value.slice(offset) })
      return parts
    }

    function visit(parent: Root | Element) {
      const children: ElementContent[] = []
      for (const node of parent.children) {
        if (node.type === 'text') {
          children.push(...linkBareMedia(node))
          continue
        }
        if (node.type !== 'element') continue
        if (node.tagName === 'a' || node.tagName === 'img') {
          const isImage = node.tagName === 'img'
          const url = isImage ? node.properties.src : node.properties.href
          const asset = typeof url === 'string' ? localAsset(url) : null
          if (asset) {
            const label = (isImage ? String(node.properties.alt || '') : linkLabel(node)) || asset.name
            remember(asset, label)
            if (isImage) {
              node.tagName = 'a'
              node.properties = { href: asset.url }
              node.children = [{ type: 'text', value: label }]
            }
          }
        } else if (node.tagName !== 'pre' && node.tagName !== 'code') visit(node)
        children.push(node)
      }
      parent.children = children
    }

    visit(tree)
    for (const asset of previews.values()) {
      tree.children.push({ type: 'element', tagName: 'div', properties: {
        dataEmployeeMediaUrl: asset.url, dataEmployeeMediaLabel: asset.name,
      }, children: [] })
    }
  }
}

function safeUrl(url: string, attribute: string): string {
  const asset = localAsset(url)
  if (asset) return asset.url
  if (attribute !== 'href') return ''
  if (url.startsWith('#')) return url
  try {
    const parsed = new URL(url)
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href
  } catch { /* Relative and malformed URLs cannot leave the message. */ }
  return ''
}

export default function EmployeeMarkdownMessage({ text }: { text: string }) {
  const { t } = useI18n()
  return <div className="employee-markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeEmployeeMedia]} skipHtml urlTransform={safeUrl} components={{
      a: ({ href, children, node: _node, ...properties }) => {
        if (!href) return <span>{children}</span>
        const asset = localAsset(href)
        if (asset) return <a {...properties} className={linkClass} href={asset.url} download={asset.name}>{children}</a>
        if (href.startsWith('#')) return <a {...properties} className={linkClass} href={href}>{children}</a>
        return <a {...properties} className={linkClass} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
      },
      img: ({ alt }) => <span>{alt || t('employee.imageLink')}</span>,
      div: ({ node, children }) => {
        const url = node?.properties.dataEmployeeMediaUrl
        const label = node?.properties.dataEmployeeMediaLabel
        return typeof url === 'string' ? <DirectorAssetPreview url={url} label={String(label || '')}/> : <div>{children}</div>
      },
      table: ({ children }) => <div className="employee-markdown-table"><table>{children}</table></div>,
    }}>{text}</ReactMarkdown>
  </div>
}
