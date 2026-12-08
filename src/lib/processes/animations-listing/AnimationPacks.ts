const generic_folders = /^(?:game|content|data|assets?|animations?|anim|anims|clips?|models?|exports?|source|raw|fbx|gltf|glb|rigsmith glb|(?:new|imported) animations?|animation packs?)$/i
const supporting_folders = /^(?:characters?|mannequins?|rigs?|poses?|skeletons?|examples?|demos?|samples?|templates?)$/i
const pack_name = /\b(?:pack|collection|bundle|set|volume)(?: \d+)?$/i

function humanize (name: string): string {
  return name.replace(/A[0-9a-f]{8,}V\d+$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^./, first => first.toUpperCase())
}

export function animation_pack_names (entries: Array<{ name: string, path: string }>): string[] {
  const candidates = entries.map(({ name, path }) => {
    const parts = path.replace(/\\/g, '/').split('/')
    const file_name = humanize((parts.pop() ?? '').replace(/\.(?:fbx|gltf|glb)$/i, '')).replace(/ (?:animations?|clips?)$/i, '')
    const folders = parts
      .filter(folder => folder && !generic_folders.test(folder.replace(/[_-]+/g, ' ').trim()))
      .map(humanize).filter(folder => folder && !generic_folders.test(folder))
    const pack_index = folders.map(folder => pack_name.test(folder)).lastIndexOf(true)
    const is_supporting_folder = pack_index !== -1 && folders.slice(pack_index + 1).some(folder => supporting_folders.test(folder))
    const explicit_pack = is_supporting_folder
      ? undefined
      : folders[pack_index] ?? (pack_name.test(file_name) ? file_name : undefined)
    const folder = folders[folders.length - 1] ?? 'Imported animations'
    const pose_folder = is_supporting_folder && folders.slice(pack_index + 1, -1).some(part => /^poses?$/i.test(part))
    const words = humanize(name.replace(/^(?:a|anim|animation)[_ -]+/i, '')).split(/[\s.]+/)
      .map(word => word.replace(/\d+$/, '')).filter(Boolean)
    const action = words[0] ?? ''
    return { folder: pose_folder ? `${folder} Poses` : folder, action, words, explicit_pack, use_clip_names: folders.length < 2, scope: folders.join('/').toLowerCase() }
  })

  const families = new Map<string, Map<string, { count: number, words: string[] }>>()
  for (const { scope, action, words, explicit_pack, use_clip_names } of candidates) {
    if (!use_clip_names || explicit_pack !== undefined || action === '') continue
    const counts = families.get(scope) ?? new Map<string, { count: number, words: string[] }>()
    const key = action.toLowerCase()
    const previous = counts.get(key)
    const mismatch = previous?.words.findIndex((word, index) => word.toLowerCase() !== words[index]?.toLowerCase()) ?? -1
    const common_words = previous === undefined ? words : previous.words.slice(0, mismatch === -1 ? words.length : mismatch)
    counts.set(key, { count: (previous?.count ?? 0) + 1, words: common_words })
    families.set(scope, counts)
  }
  const pack_labels = new Map<string, string>()
  return candidates.map(({ scope, folder, action, explicit_pack, use_clip_names }) => {
    const counts = families.get(scope)
    const family = counts?.get(action.toLowerCase())
    const repeated = (family?.count ?? 0) > 1
    const use_family = use_clip_names && repeated &&
      (scope === '' || Array.from(counts?.values() ?? []).filter(({ count }) => count > 1).length > 1)
    const name = explicit_pack ?? (use_family ? family?.words.join(' ') ?? action : folder)
    const key = name.toLowerCase()
    const existing_label = pack_labels.get(key)
    if (existing_label !== undefined) return existing_label
    pack_labels.set(key, name)
    return name
  })
}
