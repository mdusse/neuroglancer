import {AnnotationType, Sphere} from 'neuroglancer/annotation';
import {AnnotationRenderContext, AnnotationRenderHelper, registerAnnotationTypeRenderHandler} from 'neuroglancer/annotation/type_handler';
import {PerspectiveViewRenderContext} from 'neuroglancer/perspective_view/render_layer';
import {SliceViewPanelRenderContext} from 'neuroglancer/sliceview/renderlayer';
import {mat3, mat4, vec3} from 'neuroglancer/util/geom';
import {QuadRenderHelper} from 'neuroglancer/webgl/quad';
import {emitterDependentShaderGetter, ShaderBuilder, ShaderProgram} from 'neuroglancer/webgl/shader';
import {defineVectorArrayVertexShaderInput} from 'neuroglancer/webgl/shader_lib';
import {SphereRenderHelper} from 'neuroglancer/webgl/spheres';
import {getSquareCornersBuffer} from 'neuroglancer/webgl/square_corners_buffer';
import { glsl_computeCenterOrientEllipse, glsl_computeCrossSectionEllipse } from '../webgl/ellipse';

const tempMat4 = mat4.create();

const DEBUG = false;

abstract class RenderHelper extends AnnotationRenderHelper {
  defineShader(builder: ShaderBuilder) {
    super.defineShader(builder);
    const {rank} = this;
    defineVectorArrayVertexShaderInput(builder, 'float', 'CenterAndRadius', rank, 2);
    builder.addVertexCode(`
struct SubspaceParams {
  highp vec3 subspaceCenter;
  highp float subspaceRadius;
  highp float clipCoefficient;
  bool cull;
};
SubspaceParams getSubspaceParams() {
    SubspaceParams params;
  highp float modelCenter[${rank}] = getCenterAndRadius0();
  highp float modelRadius[${rank}] = getCenterAndRadius1();
  float radiusAdjustment = 1.0;
  float clipCoefficient = 1.0;
  for (int i = 0; i < ${rank}; ++i) {
    float r = modelRadius[i];
    float c = modelCenter[i];
    float x = uModelClipBounds[i];
    float clipRadius = uModelClipBounds[i + ${rank}];
    if (r != 0.0 && clipRadius != 0.0) {
      float d = c - x;
      d = d * d;
      radiusAdjustment -= d / (r * r);
    }
    float e = abs(x - clamp(x, c - r, c + r)) * clipRadius;
    clipCoefficient *= max(0.0, 1.0 - e);
  }
  radiusAdjustment = sqrt(max(0.0, radiusAdjustment));
  params.subspaceCenter = projectModelVectorToSubspace(modelCenter);
  params.subspaceRadius = projectModelVectorToSubspace(modelRadius)[0] * radiusAdjustment;
  params.clipCoefficient = clipCoefficient;
  params.cull = radiusAdjustment == 0.0;
  return params;
}
`);
  }

  enable(shader: ShaderProgram, context: AnnotationRenderContext, callback: () => void) {
    super.enable(shader, context, () => {
      const binder = shader.vertexShaderInputBinders['CenterAndRadius'];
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
 * Render a sphere (3D).
 */
class PerspectiveRenderHelper extends RenderHelper {
  private sphereRenderHelper = this.registerDisposer(new SphereRenderHelper(this.gl, 10, 10));

  private shaderGetter = emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
    this.defineShader(builder);
    this.sphereRenderHelper.defineShader(builder);
    builder.addUniform('highp vec4', 'uLightDirection');
    builder.addUniform('highp mat4', 'uNormalTransform');
    builder.addVarying('highp float', 'vClipCoefficient');
    builder.setVertexMain(`
SubspaceParams params = getSubspaceParams();
float r = params.subspaceRadius;
if (params.cull) {
  gl_Position = vec4(2.0, 0.0, 0.0, 1.0);
  return;
}
vClipCoefficient = params.clipCoefficient;
emitSphere(uModelViewProjection, uNormalTransform, params.subspaceCenter, vec3(r,r,r), uLightDirection);
${this.setPartIndex(builder)};
`);
    builder.setFragmentMain(`
emitAnnotation(vec4(1.0, 0.2, 0.2, vLightingFactor * vClipCoefficient));
`);
  });

  private tempLightVec = new Float32Array(4);

  draw(context: AnnotationRenderContext&{renderContext: PerspectiveViewRenderContext}) {
    const shader = this.shaderGetter(context.renderContext.emitter);

    this.enable(shader, context, () => {
      const {gl} = shader;

      let lightVec = <vec3>this.tempLightVec;
      let {lightDirection, ambientLighting, directionalLighting} = context.renderContext;
      vec3.scale(lightVec, lightDirection, directionalLighting);
      lightVec[3] = ambientLighting;
      gl.uniform4fv(shader.uniform('uLightDirection'), lightVec);

      gl.uniformMatrix4fv(
          shader.uniform('uNormalTransform'), /*transpose=*/ false,
          mat4.transpose(tempMat4, context.renderSubspaceInvModelMatrix));

      this.sphereRenderHelper.draw(shader, context.count);
    });
  }
}

/**
 * Render a sphere in a slice view (2D).
 */
class SliceViewRenderHelper extends RenderHelper {
  private quadRenderHelper = this.registerDisposer(new QuadRenderHelper(this.gl, 1));
  private squareCornersBuffer =
      getSquareCornersBuffer(this.gl, -1, -1, 1, 1, /*minorTiles=*/ 1, /*majorTiles=*/ 1);

  private shaderGetter = emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
    this.defineShader(builder);
    defineVectorArrayVertexShaderInput(builder, 'float', 'AnnotationColor', 3);
    builder.addUniform('highp mat4', 'uViewportToObject');
    builder.addUniform('highp mat4', 'uObjectToViewport');
    builder.addUniform('highp mat4', 'uViewportToDevice');
    builder.addAttribute('highp vec2', 'aCornerOffset');
    builder.addVarying('highp vec2', 'vCircleCoord');
    builder.addVarying('highp vec3', 'vColorOut');
    builder.addVarying('highp float', 'vClipCoefficient');
    builder.addVertexCode(glsl_computeCrossSectionEllipse);
    builder.addVertexCode(glsl_computeCenterOrientEllipse);
   // builder.addFragmentCode(`
// vec4 getSphereColor2D() {
//   // If annotation has color field: color[0..2]
//   highp float r = getAnnotationFloatFieldOptional("color[0]", 1.0);
//   highp float g = getAnnotationFloatFieldOptional("color[1]", 0.2);
//   highp float b = getAnnotationFloatFieldOptional("color[2]", 0.2);
//   return vec4(r, g, b, 0.6);
// }
// `);
    builder.setVertexMain(`
SubspaceParams params = getSubspaceParams();
if (params.cull) {
  gl_Position = vec4(2.0, 0.0, 0.0, 1.0);
  return;
}
vClipCoefficient = params.clipCoefficient;
highp float color[3] = getAnnotationColor0();
vColorOut = vec3(color[0], color[1], color[2]);
// Transformer le rayon en coordonnées viewport comme dans ellipsoid.ts
mat3 Aobject = mat3(0.0);
float r = max(params.subspaceRadius, 1e-3);
Aobject[0][0] = 1.0 / (r * r);
Aobject[1][1] = 1.0 / (r * r);
Aobject[2][2] = 1.0 / (r * r);
mat3 RviewportToObject = mat3(uViewportToObject);
mat3 Aviewport = transpose(RviewportToObject) * Aobject * RviewportToObject;
vec3 cViewport = (uObjectToViewport * vec4(params.subspaceCenter, 1.0)).xyz;
EllipseQuadraticForm quadraticForm = computeCrossSectionEllipse(Aviewport, cViewport);
vec2 u1, u2;
float a, b;
CenterOrientEllipse centerOrient = computeCenterOrientEllipse(quadraticForm);
vec2 viewportCorner = centerOrient.k +
  centerOrient.u1 * aCornerOffset.x * centerOrient.a +
  centerOrient.u2 * aCornerOffset.y * centerOrient.b;
if (centerOrient.valid) {
  gl_Position = uViewportToDevice * vec4(viewportCorner, 0.0, 1.0);
} else {
  gl_Position = vec4(2.0, 0.0, 0.0, 1.0);
}

vCircleCoord = aCornerOffset;
${this.setPartIndex(builder)};
`);
    builder.setFragmentMain(`
if (dot(vCircleCoord, vCircleCoord) > 1.0) {
  discard;
}
emitAnnotation(vec4(vColorOut, 0.6 * vClipCoefficient));
`);
  });

  draw(context: AnnotationRenderContext&{renderContext: SliceViewPanelRenderContext}) {
    const shader = this.shaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      const {gl} = shader;
      
      //gl.bindBuffer(WebGL2RenderingContext.ARRAY_BUFFER, null);
      const binder = shader.vertexShaderInputBinders['AnnotationColor'];
      binder.enable(3); // 3 composantes (r,g,b)
      binder.bind(
          context.buffer.buffer!, WebGL2RenderingContext.FLOAT, /*normalized=*/ false,
          /*stride=*/ 0, context.bufferOffset + 2 * Float32Array.BYTES_PER_ELEMENT);
      const aCornerOffset = shader.attribute('aCornerOffset');
      this.squareCornersBuffer.bindToVertexAttrib(aCornerOffset, /*components=*/ 2);
      const viewportToObject = mat4.multiply(
          mat4.create(), context.renderSubspaceInvModelMatrix,
          context.renderContext.sliceView.invViewMatrix);
      gl.uniformMatrix4fv(
          shader.uniform('uViewportToObject'), /*transpose=*/ false, viewportToObject);
      gl.uniformMatrix4fv(
          shader.uniform('uViewportToDevice'), /*transpose=*/ false,
          context.renderContext.sliceView.projectionMat);
      const objectToViewport = mat4.create();
      mat4.invert(objectToViewport, viewportToObject);
      gl.uniformMatrix4fv(
          shader.uniform('uObjectToViewport'), /*transpose=*/ false, objectToViewport);
      this.quadRenderHelper.draw(gl, context.count);
      shader.gl.disableVertexAttribArray(aCornerOffset);


      // if (DEBUG) {
      //   const center = vec3.fromValues(3406.98779296875, 3234.910400390625, 4045);
      //   const radius = 10;

      //   const Aobject = mat3.create();
      //   Aobject[0] = 1 / (radius * radius);
        
      //   const RviewportToObject = mat3.fromMat4(mat3.create(), viewportToObject);
      //   const Aviewport =
      //       mat3.multiply(mat3.create(), mat3.transpose(mat3.create(), RviewportToObject), Aobject);
      //   mat3.multiply(Aviewport, Aviewport, RviewportToObject);
      //   const cViewport = vec3.transformMat4(vec3.create(), center, objectToViewport);

      //   console.log('Aviewport', Aviewport);
      //   console.log('cViewport', cViewport);

      //   // const p = computeCrossSectionEllipseDebug(Aviewport, cViewport);
      //   // const centerOrient = computeCenterOrientEllipseDebug(p);
      //   // console.log(p);
      //   // console.log(centerOrient);
      // }
      binder.disable();
    });
  }
}

/**
 * Register sphere annotation type render handler.
 */
registerAnnotationTypeRenderHandler<Sphere>(AnnotationType.SPHERE, {
  sliceViewRenderHelper: SliceViewRenderHelper,
  perspectiveViewRenderHelper: PerspectiveRenderHelper,
  pickIdsPerInstance: 1,
  snapPosition: (/*position, data, offset*/) => {
    // position.set(new Float32Array(data, offset, position.length));
  },
  getRepresentativePoint(position, ann) {
    position.set(ann.center);
  },
  updateViaRepresentativePoint(oldAnnotation: Sphere, position: Float32Array) {
    return {...oldAnnotation, center: new Float32Array(position)};
  }
});
