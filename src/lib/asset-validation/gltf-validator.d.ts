declare module 'gltf-validator' {
  export function validateBytes (
    data: Uint8Array,
    options?: Record<string, unknown>
  ): Promise<{
    issues: {
      numErrors: number
      numWarnings: number
      numInfos: number
      messages: Array<{ code: string, severity: number, message: string, pointer?: string }>
    }
  }>
  export function validateString (json: string, options?: Record<string, unknown>): Promise<unknown>
  export const supportedExtensions: string[]
  export const version: string
  const _default: {
    validateBytes: typeof validateBytes
    validateString: typeof validateString
  }
  export default _default
}
