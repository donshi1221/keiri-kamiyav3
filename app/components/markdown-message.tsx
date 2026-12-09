import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

// 構文木（hast）のノードのうち、文字を取り出すのに要る部分だけの形
type TextNode = { value?: unknown; children?: TextNode[] }

// blockquote の中身の文字だけをつなげて取り出す。「結論」で始まる囲みかどうかを見分けるのに使う。
// React の children ではなく構文木（node）から読むのは、children だと太字などで
// 要素が入れ子になり、先頭の文字を素直に取り出せないため。
function nodeText(node: TextNode | undefined): string {
  if (!node) return ''
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(nodeText).join('')
}

const components: Components = {
  h1: ({ node: _node, ...props }) => (
    <h1 className="mt-4 mb-2 border-b border-foreground/15 pb-1 text-base font-bold" {...props} />
  ),
  h2: ({ node: _node, ...props }) => (
    <h2 className="mt-4 mb-2 border-b border-foreground/15 pb-1 text-sm font-bold" {...props} />
  ),
  h3: ({ node: _node, ...props }) => (
    <h3 className="mt-3 mb-1.5 border-b border-foreground/15 pb-1 text-sm font-bold" {...props} />
  ),
  h4: ({ node: _node, ...props }) => (
    <h4 className="mt-3 mb-1.5 border-b border-foreground/15 pb-0.5 text-sm font-bold" {...props} />
  ),
  p: ({ node: _node, ...props }) => <p className="my-2 leading-relaxed" {...props} />,
  strong: ({ node: _node, ...props }) => <strong className="font-bold" {...props} />,
  ul: ({ node: _node, ...props }) => <ul className="my-2 list-disc space-y-1 pl-5" {...props} />,
  ol: ({ node: _node, ...props }) => <ol className="my-2 list-decimal space-y-1 pl-5" {...props} />,
  // 入れ子のリストや、項目内の段落の余白で行間が開きすぎないよう詰める
  li: ({ node: _node, ...props }) => (
    <li className="[&>ol]:my-1 [&>p]:my-1 [&>ul]:my-1" {...props} />
  ),
  // 表は吹き出しより広くなりがちなので、表だけを横スクロールさせて吹き出しやページを広げない
  table: ({ node: _node, ...props }) => (
    <div className="my-2 max-w-full overflow-x-auto">
      <table className="w-full border-collapse bg-card text-xs" {...props} />
    </div>
  ),
  thead: ({ node: _node, ...props }) => <thead className="bg-muted" {...props} />,
  th: ({ node: _node, ...props }) => (
    <th className="border border-border px-2 py-1 text-left align-top font-bold" {...props} />
  ),
  td: ({ node: _node, ...props }) => (
    <td className="border border-border px-2 py-1 align-top" {...props} />
  ),
  blockquote: ({ node, ...props }) => {
    const isConclusion = nodeText(node).trimStart().startsWith('結論')
    return isConclusion ? (
      <blockquote
        className="my-2 rounded-md bg-info-subtle px-3 py-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
        {...props}
      />
    ) : (
      <blockquote
        className="my-2 border-l-2 border-muted-foreground/40 pl-3 text-muted-foreground [&>:first-child]:mt-0 [&>:last-child]:mb-0"
        {...props}
      />
    )
  },
  hr: ({ node: _node, ...props }) => <hr className="my-3 border-foreground/15" {...props} />,
  a: ({ node: _node, ...props }) => (
    <a className="underline underline-offset-2" target="_blank" rel="noopener noreferrer" {...props} />
  ),
  // コードブロック（pre の中の code）は pre 側で背景を付けるので、code の背景と余白を打ち消す
  pre: ({ node: _node, ...props }) => (
    <pre
      className="my-2 overflow-x-auto rounded-md bg-card p-2 text-xs [&>code]:bg-transparent [&>code]:p-0"
      {...props}
    />
  ),
  code: ({ node: _node, ...props }) => (
    <code className="rounded bg-card px-1 py-0.5 font-mono text-[0.9em]" {...props} />
  ),
}

// AI の回答（Markdown）を吹き出しの中で読みやすく表示する。
// HTML をそのまま描画するプラグインは入れない。AI の答えに混ざった HTML を画面の部品として動かさないため
// （react-markdown の既定どおり、HTML は描画せずに捨てる）。
export default function MarkdownMessage({ text }: { text: string }) {
  return (
    // 最初と最後の要素の外側余白を消すのは、吹き出し自体の内側余白と二重にならないようにするため
    <div className="min-w-0 break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0">
      <Markdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </Markdown>
    </div>
  )
}
