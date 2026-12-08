import Quat from './Quat'
import { type Retargeter } from './Retargeter'
import { type RigItem } from './RigItem'
import Transform from './Transform'
import Vec3 from './Vec3'

export type AdditiveAxis = 'y'

// Apply rotation to the first join in the chain
// by using one of the inverse direction as the
// rotational axis
export class AxisAdditive {
  public chainName: string
  public onAxis: AdditiveAxis
  public angle: number

  constructor (chain_name: string, axis: AdditiveAxis = 'y', rad: number = 0) {
    this.chainName = chain_name
    this.onAxis = axis
    this.angle = rad
  }

  apply (rt: Retargeter): void {
    if (this.angle === 0) return

    // ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    const ch: RigItem[] | undefined = rt.tarRig.chains[this.chainName]
    if (ch === undefined || ch.length === 0) return
    const itm = ch[0]
    const ptran: Transform = rt.pose.getWorld(itm.pidx)
    const ctran: Transform = new Transform().fromMul(ptran, rt.pose.joints[itm.idx].local) // Less computive
    // const ctran = rt.pose.getWorld( itm.idx );

    // ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    const axis = new Vec3()
    switch (this.onAxis) {
      case 'y': axis.fromQuat(ctran.rot, itm.twist); break
      default:
        console.log('ERROR : AxisAdditive - Axis not implemented', this.onAxis)
        return
    }

    // ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    const q = new Quat()
      .fromAxisAngle(axis, this.angle) // Compute WS Rotation
      .mul(ctran.rot) // Apply to joint
      .pmulInvert(ptran.rot) // To LocalSpace

    rt.pose.setRot(itm.idx, q)
  }
}
