import { describe, expect, it } from 'vitest'
import { Bone, BufferGeometry, Float32BufferAttribute, Matrix4, MeshBasicMaterial, Skeleton, SkinnedMesh } from 'three'
import { type RigIdentityData } from '../project/ProjectSchema.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

const RIG_ID = 'rig_clothing'

/** One base quad strip; every clothing piece below is cut from it, so they all share topology. */
const BASE = [0, 1, 0.1, 0.3, 1, 0.1, 0.3, 1.4, 0.1, 0, 1.4, 0.1, -0.3, 1.4, 0.1, -0.3, 1, 0.1]
const INDEX = [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5]

function build_skeleton_bones (): Bone[] {
  const root = new Bone(); root.name = 'root'
  const spine = new Bone(); spine.name = 'spine'; spine.position.set(0, 1, 0); root.add(spine)
  const armL = new Bone(); armL.name = 'arm_l'; armL.position.set(0.2, 0.4, 0); spine.add(armL)
  const armR = new Bone(); armR.name = 'arm_r'; armR.position.set(-0.2, 0.4, 0); spine.add(armR)
  root.updateMatrixWorld(true)
  return [root, spine, armL, armR]
}

interface Piece {
  name: string
  positions: number[]
  index?: number[]
  /** Nudges one joint's inverse bind matrix, as binding the mesh at another pose would. */
  bindOffset?: number
}

function build_character (pieces: Piece[]): { bones: Bone[], meshes: SkinnedMesh[] } {
  const bones = build_skeleton_bones()
  const meshes = pieces.map((piece) => {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(piece.positions, 3))
    geometry.setIndex(piece.index ?? INDEX)
    const count = piece.positions.length / 3
    geometry.setAttribute('skinIndex', new Float32BufferAttribute(Array.from({ length: count }, (_, i) => [1 + (i % 3), 0, 0, 0]).flat(), 4))
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(Array.from({ length: count }, () => [1, 0, 0, 0]).flat(), 4))
    const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial())
    mesh.name = piece.name
    const skeleton = new Skeleton(bones)
    if (piece.bindOffset !== undefined) {
      skeleton.boneInverses[2] = skeleton.boneInverses[2].clone().multiply(new Matrix4().makeTranslation(piece.bindOffset, 0, 0))
    }
    // Passing the bind matrix keeps bind() from recalculating the inverses at the current pose.
    mesh.bind(skeleton, new Matrix4())
    return mesh
  })
  return { bones, meshes }
}

function register (pieces: Piece[], saved?: RigIdentityData): { data: RigIdentityData, skinIds: string[] } {
  const { bones, meshes } = build_character(pieces)
  const data = new RigIdentityRegistry(RIG_ID).register_skeleton(new Skeleton(bones), meshes, saved)
  return { data, skinIds: meshes.map((mesh) => mesh.userData.m2mSkinId as string) }
}

const shifted = (dx: number, dy = 0, dz = 0): number[] => BASE.map((value, i) => value + [dx, dy, dz][i % 3])
const SHIRT: Piece = { name: 'Shirt', positions: BASE }
const VEST: Piece = { name: 'Vest', positions: shifted(0, 0, 0.002) } // a 2 mm layer over the shirt
const CLOAK: Piece = { name: 'Cloak', positions: [...BASE, 0, 0.6, 0.15], index: [...INDEX, 0, 5, 6] }

describe('RigIdentityRegistry skin binding identities', () => {
  it('keeps every clothing piece on a shared skeleton distinct, even with identical topology', () => {
    const { data, skinIds } = register([SHIRT, VEST, CLOAK])

    expect(new Set(skinIds).size).toBe(3)
    expect(data.skins[0].meshTopology).toBe(data.skins[1].meshTopology)
    expect(data.skins[0].meshGeometry).not.toEqual(data.skins[1].meshGeometry)
    expect(data.skins.every((skin) => skin.jointBoneIds.length === 4)).toBe(true)
    // A plain reload keeps all three.
    expect(register([SHIRT, VEST, CLOAK], data).skinIds).toEqual(skinIds)
    expect(register([CLOAK, SHIRT, VEST], data).skinIds).toEqual([skinIds[2], skinIds[0], skinIds[1]])
  })

  it('follows the geometry when an exporter swaps the names of pieces cut from one base mesh', () => {
    const saved = register([SHIRT, VEST, CLOAK])
    const swapped = register([{ ...SHIRT, name: 'Vest' }, { ...VEST, name: 'Shirt' }, CLOAK], saved.data)

    expect(swapped.skinIds).toEqual(saved.skinIds)
    expect(swapped.data.skins.find((skin) => skin.skinId === saved.skinIds[0])?.meshName).toBe('Vest')
  })

  it('never hands a removed piece\'s identity to a new piece that only shares its topology', () => {
    const saved = register([SHIRT, CLOAK])
    const tunic: Piece = { name: 'Tunic', positions: shifted(0, -0.05, 0.004) }
    const reloaded = register([tunic, CLOAK], saved.data)

    expect(reloaded.skinIds[0]).not.toBe(saved.skinIds[0])
    expect(reloaded.skinIds[0]).toBe('skin_Tunic')
    expect(reloaded.skinIds[1]).toBe(saved.skinIds[1])
  })

  it('tells apart identical meshes that were bound at different poses', () => {
    const padA: Piece = { name: 'Pad.000', positions: BASE }
    const padB: Piece = { name: 'Pad.001', positions: BASE, bindOffset: 0.05 }
    const saved = register([padA, padB])
    expect(saved.data.skins[0].meshGeometry).toEqual(saved.data.skins[1].meshGeometry)
    expect(saved.data.skins[0].bindSignature).not.toEqual(saved.data.skins[1].bindSignature)

    // The exporter renumbers them; only the bind says which is which.
    const renumbered = register([{ ...padA, name: 'Pad.001' }, { ...padB, name: 'Pad.000' }], saved.data)
    expect(renumbered.skinIds).toEqual(saved.skinIds)
  })

  it('keeps a piece\'s identity by name after it is edited or the whole model is rescaled on load', () => {
    const saved = register([SHIRT, VEST, CLOAK])
    const sculpted = BASE.slice()
    sculpted[7] += 0.03
    expect(register([{ ...SHIRT, positions: sculpted }, VEST, CLOAK], saved.data).skinIds).toEqual(saved.skinIds)

    const rescale = (piece: Piece): Piece => ({ ...piece, positions: piece.positions.map((value) => value * 1.25), bindOffset: 0.01 })
    expect(register([SHIRT, VEST, CLOAK].map(rescale), saved.data).skinIds).toEqual(saved.skinIds)
  })

  it('still matches saved skins from before geometry and bind signatures existed', () => {
    const saved = register([SHIRT])
    const legacy = structuredClone(saved.data)
    for (const skin of legacy.skins) {
      delete skin.meshGeometry
      delete skin.bindSignature
    }
    // Renamed, so only topology connects it to the saved skin.
    expect(register([{ ...SHIRT, name: 'Shirt_LOD0' }], legacy).skinIds).toEqual(saved.skinIds)
  })
})
