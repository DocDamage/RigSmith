import JSZip from 'jszip'
import { Mesh, MeshPhongMaterial, SRGBColorSpace } from 'three'
import { describe, expect, it } from 'vitest'
import { ModelZipLoader } from './ModelZipLoader.ts'

describe('ModelZipLoader', () => {
  it('loads an OBJ with a case-insensitive relative MTL reference', async () => {
    const zip = new JSZip()
    zip.file('mesh/Character.OBJ', [
      'mtllib ../Materials/Character.mtl',
      'o Character',
      'v 0 0 0',
      'v 1 0 0',
      'v 0 1 0',
      'usemtl Skin',
      'f 1 2 3'
    ].join('\n'))
    zip.file('materials/CHARACTER.MTL', 'newmtl Skin\nKd 1 0 0')

    const scene = await new ModelZipLoader().loadModelFromZip(await zip.generateAsync({ type: 'arraybuffer' }))
    const mesh = scene.children[0] as Mesh
    expect(mesh).toBeInstanceOf(Mesh)
    expect(mesh.geometry.getAttribute('position').count).toBe(3)
    expect(mesh.material).toBeInstanceOf(MeshPhongMaterial)
    expect((mesh.material as MeshPhongMaterial).color.getHex(SRGBColorSpace)).toBe(0xff0000)
  })

  it('prefers a packaged FBX over a companion OBJ', async () => {
    const zip = new JSZip()
    zip.file('mesh/preview.obj', 'o Preview')
    zip.file('mesh/Character.FBX', 'test bytes')
    const info = await new ModelZipLoader().analyzeZip(await zip.generateAsync({ type: 'arraybuffer' }))
    expect(info).toMatchObject({ fileName: 'mesh/Character.FBX', format: 'fbx' })
  })
})
