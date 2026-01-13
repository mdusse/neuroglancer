/** Line of spheres annotation rendering 
 * @file Support for rendering line of spheres annotations.
 * By Mathilde Dussert
*/

import {AnnotationType, LineOfSpheres} from 'neuroglancer/annotation';
import {AnnotationRenderContext, AnnotationRenderHelper, registerAnnotationTypeRenderHandler} from 'neuroglancer/annotation/type_handler';
import {PerspectiveViewRenderContext} from 'neuroglancer/perspective_view/render_layer';
import {SliceViewPanelRenderContext} from 'neuroglancer/sliceview/renderlayer';
import {emitterDependentShaderGetter, ShaderBuilder, ShaderProgram} from 'neuroglancer/webgl/shader';
import {defineVectorArrayVertexShaderInput} from 'neuroglancer/webgl/shader_lib';
import {SphereRenderHelper} from 'neuroglancer/webgl/spheres';
import {QuadRenderHelper} from 'neuroglancer/webgl/quad';
import {getSquareCornersBuffer} from 'neuroglancer/webgl/square_corners_buffer';
import {mat4, vec3} from 'neuroglancer/util/geom';

const tempMat4 = mat4.create();
abstract class BaseRenderHelper extends AnnotationRenderHelper {
  defineShader(builder: ShaderBuilder) {
    super.defineShader(builder);
    const {rank} = this;
    defineVectorArrayVertexShaderInput(builder, 'float', 'EndpointsAndParams', rank, 3);
    builder.addVertexCode(`
struct SphereParams {
  highp vec3 center;
  highp float radius;
  highp float clipCoefficient;
  bool cull;
};

SphereParams getSphereParams(uint sphereIndex) {
  SphereParams p;

  highp float A[${rank}] = getEndpointsAndParams0();
  highp float B[${rank}] = getEndpointsAndParams1();
  highp float radius = getEndpointsAndParams2()[0];

  vec3 dir = vec3(B[0]-A[0], B[1]-A[1], B[2]-A[2]);
  float len = length(dir);

  if (len == 0.0) {
    p.cull = true;
    return p;
  }

  float t = float(sphereIndex)/(float(numSpheres)-1.0); // evenly spaced
  p.center = A + t*dir;
  p.radius = radius;
  p.clipCoefficient = 1.0;
  p.cull=false;
  return p;
}
`);
  }

  enable(shader: ShaderProgram, context: AnnotationRenderContext, callback: () => void) {
    super.enable(shader, context, () => {
      const binder = shader.vertexShaderInputBinders['EndpointsAndParams'];
      binder.enable(1);
      binder.bind(
          context.buffer.buffer!, WebGL2RenderingContext.FLOAT, /*normalized=*/ false,
          /*stride=*/ 0, context.bufferOffset);
      callback();
      binder.disable();
    });
  }
}

/**
 * Perspective 3D rendering
 */
class PerspectiveRenderHelper extends BaseRenderHelper {
  private sphereHelper = this.registerDisposer(new SphereRenderHelper(this.gl, 10, 10));

  private shaderGetter = emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
    this.defineShader(builder);
    this.sphereHelper.defineShader(builder);
    builder.addUniform('highp mat4', 'uNormalTransform');
    builder.addVarying('highp float', 'vClip');
    builder.addFragmentCode(`
vec4 getSphereColor() {
  highp float r = getAnnotationFloatFieldOptional("color[0]", 0.8);
  highp float g = getAnnotationFloatFieldOptional("color[1]", 0.2);
  highp float b = getAnnotationFloatFieldOptional("color[2]", 0.2);
  return vec4(r,g,b,1.0);
}`);
    builder.setVertexMain(`
uint idx = getPrimitiveIndex();
SphereParams s = getSphereParams(idx);

if(s.cull) { gl_Position = vec4(2.0,0.0,0.0,1.0); return; }
vClip = s.clipCoefficient;
emitSphere(uModelViewProjection, uNormalTransform, s.center, s.radius, vec4(0,0,1,1));
`);
    builder.setFragmentMain(`
emitAnnotation(vec4(getSphereColor().rgb, getSphereColor().a*vClip));
`);
  });

  draw(context: AnnotationRenderContext & {renderContext: PerspectiveViewRenderContext}) {
    const shader = this.shaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      this.gl.uniformMatrix4fv(
        shader.uniform('uNormalTransform'), false,
        mat4.transpose(mat4.create(), context.renderSubspaceInvModelMatrix)
      );
      this.sphereHelper.draw(shader, context.count);
    });
  }
}

/** 
 * Slice view rendering
 */
class SliceViewRenderHelper extends BaseRenderHelper {
  private quadHelper = this.registerDisposer(new QuadRenderHelper(this.gl, 1));
  private squareCornersBuffer = getSquareCornersBuffer(this.gl, 0, -1, 1, 1, 1, 1);

  draw(context: AnnotationRenderContext & {renderContext: SliceViewPanelRenderContext}) {
    const shader = emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
      this.defineShader(builder);
      builder.addUniform('highp mat4', 'uViewportToDevice');
      builder.addUniform('highp mat4', 'uViewportToObject');
      builder.addUniform('highp mat4', 'uObjectToViewport');
      builder.addAttribute('highp vec2', 'aCornerOffset');
      builder.addVarying('highp float', 'vCircleCoord');
      builder.addVarying('highp float', 'vClipCoefficient');
      builder.setVertexMain(`
uint idx = getPrimitiveIndex();
SphereParams s = getSphereParams(idx);

if(s.cull) { gl_Position = vec4(2.0,0.0,0.0,1.0); return; }
vClipCoefficient = s.clipCoefficient;
vec3 centerViewport = (uObjectToViewport * vec4(s.center, 1.0)).xyz;
vec2 cornerViewport = centerViewport.xy + aCornerOffset * s.radius;
gl_Position = uViewportToDevice * vec4(cornerViewport, 0.0, 1.0);
vCircleCoord = aCornerOffset;
`);
    builder.setFragmentMain(`
if (dot(vCircleCoord, vCircleCoord) > 1.0) {
  discard;
}
vec4 c = vec4(
  getAnnotationFloatFieldOptional("color[0]", 0.8),
  getAnnotationFloatFieldOptional("color[1]", 0.2),
  getAnnotationFloatFieldOptional("color[2]", 0.2),
  0.6);
emitAnnotation(vec4(c.rgb, c.a * vClipCoefficient));
`);
    })(context.renderContext.emitter);

    this.enable(shader, context, () => {
      const aCornerOffsetBinder = shader.attribute('aCornerOffset');
      this.squareCornersBuffer.bindToVertexAttrib(aCornerOffsetBinder, 2);
      const viewportToObject = mat4.multiply(
          tempMat4, context.renderSubspaceInvModelMatrix,
          context.renderContext.sliceView.invViewMatrix);
      this.gl.uniformMatrix4fv(
          shader.uniform('uViewportToObject'), false, viewportToObject);
      this.gl.uniformMatrix4fv(
          shader.uniform('uObjectToViewport'), false,
          context.renderContext.sliceView.projectionMat);
      const objectToViewport = tempMat4;
      mat4.invert(objectToViewport, viewportToObject);
      this.gl.uniformMatrix4fv(
          shader.uniform('uObjectToViewport'), false, objectToViewport);
      this.quadHelper.draw(this.gl, context.count);
    });
  }
}

registerAnnotationTypeRenderHandler<LineOfSpheres>(AnnotationType.LINE_OF_SPHERES, {
  sliceViewRenderHelper: SliceViewRenderHelper,
  perspectiveViewRenderHelper: PerspectiveRenderHelper,
  pickIdsPerInstance: 1,
  snapPosition: () => {},
  getRepresentativePoint(out, ann) { out.set(ann.pointA); },
  updateViaRepresentativePoint(old, pos) { return {...old, pointA: new Float32Array(pos)}; }
});
  
