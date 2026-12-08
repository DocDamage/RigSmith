import { Mesh2MotionEngine } from './Mesh2MotionEngine'
import { consume_pending_character_upload } from './lib/MixamoShell'
import { RigSessionBridge } from './lib/session/RigSessionBridge'
import { RigConfig } from './lib/RigConfig'
import { SkeletonType } from './lib/enums/SkeletonType'

export class CustomModelUploadBootstrap {
  private readonly mesh2motion_engine: Mesh2MotionEngine
  private readonly rig_session: RigSessionBridge

  constructor () {
    this.mesh2motion_engine = new Mesh2MotionEngine()
    this.rig_session = new RigSessionBridge(this.mesh2motion_engine)
    void this.load_pending_upload()
  }

  private async load_pending_upload (): Promise<void> {
    try {
      const pending_file = await consume_pending_character_upload()
      if (pending_file !== null) {
        // a character the user just picked wins over an older unfinished rig
        this.mesh2motion_engine.load_model_step.load_uploaded_file(pending_file)
        return
      }
    } catch (error) {
      console.error('Failed to resume pending upload:', error)
    }

    try {
      const params = new URLSearchParams(window.location.search)
      if (params.get('example') === 'human') {
        const example = RigConfig.by_skeleton_type(SkeletonType.Human)?.model_file
        if (example !== undefined) {
          this.mesh2motion_engine.load_model_step.load_reference_model(`/${example}`)
          return
        }
      }
      await this.rig_session.offer_restore(params.get('resume') === 'rig')
    } catch (error) {
      console.warn('Could not check for an autosaved rig session:', error)
    }
  }
}

// instantiate the class to setup event listeners
new CustomModelUploadBootstrap()
