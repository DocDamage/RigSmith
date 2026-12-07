import { describe, it, expect, beforeEach } from 'vitest'
import {
  DownloadSettings,
  ExportContents,
  ExportFormat,
  ExportFps,
  FbxExportPreset,
  KeyframeReduction
} from './DownloadSettings'
import { SkeletonType } from '../../enums/SkeletonType'

describe('DownloadSettings persistence', () => {
  beforeEach(() => {
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('persists export preferences across character switches and new instances', () => {
    const settings = new DownloadSettings()
    settings.set_export_format(ExportFormat.FBX)
    settings.set_fbx_export_preset(FbxExportPreset.Unity)
    settings.set_export_contents(ExportContents.Skeleton)
    settings.set_export_fps(ExportFps.Fps60)
    settings.set_keyframe_reduction(KeyframeReduction.Keyframes)

    settings.update_download_settings_ui_visibility(SkeletonType.Fox)

    expect(settings.export_format()).toBe(ExportFormat.FBX)
    expect(settings.fbx_export_preset()).toBe(FbxExportPreset.Unity)
    expect(settings.export_contents()).toBe(ExportContents.Skeleton)
    expect(settings.export_fps()).toBe(60)
    expect(settings.keyframe_reduction()).toBe(KeyframeReduction.Keyframes)

    const reloaded = new DownloadSettings()
    expect(reloaded.export_format()).toBe(ExportFormat.FBX)
    expect(reloaded.fbx_export_preset()).toBe(FbxExportPreset.Unity)
    expect(reloaded.export_contents()).toBe(ExportContents.Skeleton)
    expect(reloaded.export_fps()).toBe(60)
    expect(reloaded.keyframe_reduction()).toBe(KeyframeReduction.Keyframes)
  })
})
