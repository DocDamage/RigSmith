import { Mesh2MotionEngine } from './Mesh2MotionEngine'
import { consume_pending_character_upload } from './lib/MixamoShell'

export class CustomModelUploadBootstrap {
  private readonly mesh2motion_engine: Mesh2MotionEngine

  constructor () {
    this.mesh2motion_engine = new Mesh2MotionEngine()
    void this.load_pending_upload()
  }

  private async load_pending_upload (): Promise<void> {
    try {
      const pending_file = await consume_pending_character_upload()
      if (pending_file !== null) {
        this.mesh2motion_engine.load_model_step.load_uploaded_file(pending_file)
      }
    } catch (error) {
      console.error('Failed to resume pending upload:', error)
    }
  }
}

// instantiate the class to setup event listeners
const app = new CustomModelUploadBootstrap()
