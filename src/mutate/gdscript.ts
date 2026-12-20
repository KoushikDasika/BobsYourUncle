import { getParser, walk, type Node } from '../lang/treesitter.js'
import { applyMutant, makeMutant, type Mutant } from './model.js'

/** Defaults per return annotation for the extreme mutant (PLAN 7.5). */
const DEFAULTS: Record<string, string> = {
  bool: 'return false',
  int: 'return 0',
  float: 'return 0.0',
  String: 'return ""',
  StringName: 'return &""',
  NodePath: 'return ^""',
  Array: 'return []',
  Dictionary: 'return {}',
  void: 'pass',
}

/** Godot value types: the default is the zero-argument constructor. Other types are objects and take null. */
const VALUE_TYPES = new Set([
  'Vector2', 'Vector2i', 'Vector3', 'Vector3i', 'Vector4', 'Vector4i', 'Color', 'Rect2', 'Rect2i', 'Transform2D', 'Transform3D',
  'Basis', 'Quaternion', 'Plane', 'AABB', 'Projection', 'Callable', 'Signal', 'RID',
  'PackedByteArray', 'PackedInt32Array', 'PackedInt64Array', 'PackedFloat32Array', 'PackedFloat64Array', 'PackedStringArray',
  'PackedVector2Array', 'PackedVector3Array', 'PackedVector4Array', 'PackedColorArray',
])

const SWAPS: Record<string, string> = { '<': '<=', '<=': '<', '>': '>=', '>=': '>', '==': '!=', '!=': '==', '+': '-', '-': '+', and: 'or', or: 'and', '&&': '||', '||': '&&' }

/** Files bbyu never mutates: tests and addons. */
export function isMutable(file: string): boolean {
  return !/(^|\/)addons\//.test(file) && !/(^|\/)tests?\//.test(file) && !/_test\.gd$/.test(file)
}

function returnDefault(fn: Node): string {
  const type = fn.childForFieldName('return_type')
  if (type) {
    const base = (type.firstNamedChild?.type === 'subscript' ? type.firstNamedChild.firstNamedChild : type.firstNamedChild)?.text ?? type.text
    if (DEFAULTS[base]) return DEFAULTS[base]
    return VALUE_TYPES.has(base) ? `return ${base}()` : 'return null'
  }
  // Untyped: return null if the function returns a value anywhere, else pass.
  let returnsValue = false
  const body = fn.childForFieldName('body')
  if (body) {
    walk(body, (n) => {
      if (n.type === 'lambda' || n.type === 'function_definition') return false
      if (n.type === 'return_statement' && n.namedChildCount > 0) returnsValue = true
    })
  }
  return returnsValue ? 'return null' : 'pass'
}

/** The extreme mutant: the function body replaced by `pass` or its return type's default. */
function extremeMutant(file: string, text: string, fn: Node): Mutant | null {
  const body = fn.childForFieldName('body')
  if (!body) return null
  const stmts = body.namedChildren.filter((c): c is Node => !!c && c.type !== 'comment')
  if (!stmts.length) return null
  const replacement = returnDefault(fn)
  const start = stmts[0].startIndex
  const end = body.endIndex
  if (text.slice(start, end).replace(/#.*$/gm, '').trim() === replacement) return null
  const name = fn.childForFieldName('name')?.text ?? '?'
  return makeMutant(file, text, start, end, `body->${replacement}`, replacement, 'gdscript', `${name}(): body replaced by ${replacement}`, true)
}

function insideAnnotation(n: Node): boolean {
  for (let p = n.parent; p; p = p.parent) if (p.type === 'annotation' || p.type === 'annotations') return true
  return false
}

function operatorMutants(file: string, text: string, root: Node): Mutant[] {
  const out: Mutant[] = []
  walk(root, (n) => {
    if (n.type === 'annotations' || n.type === 'annotation' || n.type === 'signal_statement') return false
    if (n.type === 'binary_operator') {
      for (const c of n.children) {
        if (c && !c.isNamed && SWAPS[c.type]) out.push(makeMutant(file, text, c.startIndex, c.endIndex, `${c.type}->${SWAPS[c.type]}`, SWAPS[c.type], 'gdscript'))
      }
    } else if ((n.type === 'integer' || n.type === 'float') && !insideAnnotation(n)) {
      const v = n.type === 'integer' ? parseIntLiteral(n.text) : Number(n.text.replace(/_/g, ''))
      if (v !== null && Number.isFinite(v)) {
        const r = n.type === 'integer' ? String(v + 1) : formatFloat(v + 1)
        out.push(makeMutant(file, text, n.startIndex, n.endIndex, 'literal+1', r, 'gdscript'))
      }
    } else if (n.type === 'true' || n.type === 'false') {
      const r = n.type === 'true' ? 'false' : 'true'
      out.push(makeMutant(file, text, n.startIndex, n.endIndex, `${n.type}->${r}`, r, 'gdscript'))
    }
  })
  return out
}

function parseIntLiteral(s: string): number | null {
  const t = s.replace(/_/g, '')
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16)
  if (/^0b[01]+$/i.test(t)) return parseInt(t.slice(2), 2)
  return /^\d+$/.test(t) ? Number(t) : null
}

function formatFloat(v: number): string {
  const s = String(v)
  return /[.e]/i.test(s) ? s : `${s}.0`
}

/**
 * All mutants for one GDScript file: extreme mutants first (one per function),
 * then operator mutants, each checked to still parse. `file` is only a label.
 */
export async function gdscriptMutants(file: string, text: string): Promise<Mutant[]> {
  const parser = await getParser('gdscript')
  const tree = parser.parse(text)
  if (!tree) return []
  const extreme: Mutant[] = []
  walk(tree.rootNode, (n) => {
    if (n.type === 'function_definition') {
      const m = extremeMutant(file, text, n)
      if (m) extreme.push(m)
    }
  })
  const all = [...extreme, ...operatorMutants(file, text, tree.rootNode)]
  tree.delete()
  const seen = new Set<string>()
  const out: Mutant[] = []
  for (const m of all) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    if (await parsesAsGdscript(m, text)) out.push(m)
  }
  return out
}

/** True when the file with the mutant applied has no syntax error. */
export async function parsesAsGdscript(m: Mutant, text: string): Promise<boolean> {
  const applied = applyMutant(text, m)
  if (!applied.ok) return false
  return gdscriptParses(applied.text)
}

export async function gdscriptParses(text: string): Promise<boolean> {
  const parser = await getParser('gdscript')
  const tree = parser.parse(text)
  if (!tree) return false
  const ok = !tree.rootNode.hasError
  tree.delete()
  return ok
}
