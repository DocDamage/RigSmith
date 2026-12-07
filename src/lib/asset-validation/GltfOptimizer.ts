import { type Document, WebIO } from '@gltf-transform/core'
import { dedup, prune, resample } from '@gltf-transform/functions'
import { AssetValidator, type KhronosValidationResult } from './AssetValidator.ts'

export interface GltfOptimizationOptions {
  enableDeduplication: boolean
  enableSafePruning: boolean
  enableAnimationResample: boolean
  protectedNodeNames: string[]
  expectedCustomMetadataKey?: string
}

export interface GltfRoundTripReport {
  passed: boolean
  originalBytes: number
  optimizedBytes: number
  preservedProtectedNodes: string[]
  missingProtectedNodes: string[]
  preservedMetadata: boolean
  nodeCount: number
  skinCount: number
  animationCount: number
  khronosValidation: KhronosValidationResult
  errors: string[]
}

/**
 * A4 — Character-safe GLB optimization using `@gltf-transform/core` + `@gltf-transform/functions`,
 * preserving tail endpoints, rigid weapon sockets, skin bindings, and custom runtime metadata,
 * followed by Khronos validation and reimport verification.
 */
export class GltfOptimizer {
  public static async optimize_and_verify (
    sourceGlbBytes: Uint8Array | ArrayBuffer,
    options: GltfOptimizationOptions
  ): Promise<{ glbBytes: Uint8Array, report: GltfRoundTripReport }> {
    const inputBytes = sourceGlbBytes instanceof Uint8Array
      ? sourceGlbBytes
      : new Uint8Array(sourceGlbBytes)

    const io = new WebIO()
    const doc = await io.readBinary(inputBytes)

    // Snapshot pre-optimization custom metadata & protected node presence
    const rootExtras = doc.getRoot().getExtras() as Record<string, unknown>
    const hadMetadata = options.expectedCustomMetadataKey !== undefined
      ? options.expectedCustomMetadataKey in rootExtras
      : Object.keys(rootExtras).length > 0

    const protectedSet = new Set(options.protectedNodeNames)

    if (options.enableDeduplication) {
      await doc.transform(dedup())
    }

    if (options.enableSafePruning) {
      // `keepLeaves: true` and `keepAttributes: true` avoid stripping tail_tip / sockets / paint attributes
      await doc.transform(prune({ keepLeaves: true, keepAttributes: true }))
    }

    if (options.enableAnimationResample) {
      await doc.transform(resample())
    }

    // Restore root extras explicitly if any transform touched root metadata
    if (hadMetadata) {
      doc.getRoot().setExtras({ ...rootExtras })
    }

    const optimizedBytes = await io.writeBinary(doc)

    // Round-trip reimport check + Khronos glTF-Validator
    const reimportedDoc = await io.readBinary(optimizedBytes)
    const khronosValidation = await AssetValidator.validate_glb_bytes(optimizedBytes)
    const report = this.build_roundtrip_report(
      doc,
      reimportedDoc,
      inputBytes.byteLength,
      optimizedBytes.byteLength,
      protectedSet,
      options.expectedCustomMetadataKey,
      hadMetadata,
      khronosValidation
    )

    return { glbBytes: optimizedBytes, report }
  }

  private static build_roundtrip_report (
    _before: Document,
    reimported: Document,
    originalBytes: number,
    optimizedBytes: number,
    protectedSet: Set<string>,
    expectedMetadataKey: string | undefined,
    hadMetadata: boolean,
    khronosValidation: KhronosValidationResult
  ): GltfRoundTripReport {
    const errors: string[] = []
    const root = reimported.getRoot()
    const reimportedNames = new Set(root.listNodes().map((n) => n.getName()))

    const preservedProtectedNodes: string[] = []
    const missingProtectedNodes: string[] = []
    for (const name of protectedSet) {
      if (reimportedNames.has(name)) {
        preservedProtectedNodes.push(name)
      } else {
        missingProtectedNodes.push(name)
        errors.push(`Protected node "${name}" was lost during GLB optimization.`)
      }
    }

    const extras = root.getExtras() as Record<string, unknown>
    const preservedMetadata = !hadMetadata || (
      expectedMetadataKey !== undefined ? expectedMetadataKey in extras : Object.keys(extras).length > 0
    )
    if (!preservedMetadata) {
      errors.push('Custom runtime metadata was stripped during GLB optimization.')
    }

    for (const skin of root.listSkins()) {
      const joints = skin.listJoints()
      const ibm = skin.getInverseBindMatrices()
      if (joints.length === 0) {
        errors.push(`Skin "${skin.getName()}" has zero joints after optimization.`)
      }
      if (ibm !== null && ibm.getCount() !== joints.length) {
        errors.push(`Skin "${skin.getName()}" joint count (${joints.length}) != IBM count (${ibm.getCount()}).`)
      }
    }

    if (!khronosValidation.passed) {
      errors.push(`Khronos glTF-Validator reported ${khronosValidation.numErrors} error(s).`)
    }

    return {
      passed: errors.length === 0,
      originalBytes,
      optimizedBytes,
      preservedProtectedNodes,
      missingProtectedNodes,
      preservedMetadata,
      nodeCount: root.listNodes().length,
      skinCount: root.listSkins().length,
      animationCount: root.listAnimations().length,
      khronosValidation,
      errors
    }
  }
}
