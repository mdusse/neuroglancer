import {AnnotationType, Polyline} from 'neuroglancer/annotation';
import {AnnotationRenderContext, AnnotationRenderHelper, registerAnnotationTypeRenderHandler} from 'neuroglancer/annotation/type_handler';
import {tile2dArray} from 'neuroglancer/util/array';
import {projectPointToLineSegment} from 'neuroglancer/util/geom';
import {getMemoizedBuffer} from 'neuroglancer/webgl/buffer';
import {CircleShader, VERTICES_PER_CIRCLE} from 'neuroglancer/webgl/circles';
import {LineShader} from 'neuroglancer/webgl/lines';
import {emitterDependentShaderGetter, ShaderBuilder, ShaderProgram} from 'neuroglancer/webgl/shader';
import {defineVectorArrayVertexShaderInput} from 'neuroglancer/webgl/shader_lib';
import {SphereRenderHelper} from 'neuroglancer/webgl/spheres';
// import {QuadRenderHelper} from 'neuroglancer/webgl/quad';
// import {getSquareCornersBuffer} from 'neuroglancer/webgl/square_corners_buffer';
import { PerspectiveViewRenderContext } from '../perspective_view/render_layer';
import { SliceViewPanelRenderContext } from '../sliceview/renderlayer';

const FULL_OBJECT_PICK_OFFSET = 0;
const ENDPOINTS_PICK_OFFSET = FULL_OBJECT_PICK_OFFSET + 1;
const PICK_IDS_PER_INSTANCE = ENDPOINTS_PICK_OFFSET + 2;


function getEndpointIndexArray() {
  return tile2dArray(
      new Uint8Array([0, 1]), /*majorDimension=*/ 1, /*minorTiles=*/ 1,
      /*majorTiles=*/ VERTICES_PER_CIRCLE);
}

abstract class BasePolylineRenderHelper extends AnnotationRenderHelper {
  defineShader(builder: ShaderBuilder): void {
    super.defineShader(builder);
    const {rank} = this;
    defineVectorArrayVertexShaderInput(builder, 'float', 'VertexPosition', rank, 2);
  }

  enable(shader: ShaderProgram, context: AnnotationRenderContext, callback: () => void): void {
    super.enable(shader, context, () => {
      const binder = shader.vertexShaderInputBinders['VertexPosition'];
      binder.enable(1);
      binder.bind(
        context.buffer.buffer!, WebGL2RenderingContext.FLOAT, /*normalized=*/ false, 
        /*stride=*/0, context.bufferOffset);
      callback();
      binder.disable();
    });
  }
}
// class RenderHelper extends AnnotationRenderHelper {


/**
 * Polyline rendering for perspective views
 */

class PerspectivePolylineRenderHelper extends BasePolylineRenderHelper {
  private lineShader = this.registerDisposer(new LineShader(this.gl, 1))
  private sphereHelper = this.registerDisposer(new SphereRenderHelper(this.gl, 10, 10));
  // private endpointIndexBuffer =
  //     this.registerDisposer(getMemoizedBuffer(
  //       this.gl, WebGL2RenderingContext.ARRAY_BUFFER, getEndpointIndexArray)).value;
  private edgeShaderGetter =
      emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
        const {rank} = this;  
        this.defineShader(builder);
        this.lineShader.defineShader(builder);
        builder.addVarying(`highp float[${rank}]`, 'vModelPosition');
        builder.setVertexMain(`
  float modelPositionA[${rank}] = getVertexPosition0();
  float modelPositionB[${rank}] = getVertexPosition1();
  for (int i = 0; i < ${rank}; ++i) {
    vModelPosition[i] = mix(modelPositionA[i], modelPositionB[i], getLineEndpointCoefficient());
  }
  emitLine(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionA), 1.0),
           uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionB), 1.0));
  ${this.setPartIndex(builder)};
`);
        builder.setFragmentMain(`
  float clipCoefficient = getSubspaceClipCoefficient(vModelPosition);
  emitAnnotation(vec4(vColor.rgb, vColor.a * getLineAlpha() *
                                  ${this.getCrossSectionFadeFactor()} *
                                  clipCoefficient));
`);
      });

  private sphereShaderGetter =
      emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
        const {rank} = this;
        this.defineShader(builder);
        builder.addUniform('highp float', 'uSphereRadius');
        builder.addAttribute('highp vec2', 'aCornerOffset');
        builder.addVarying('highp float', 'vCircleCoord');
        builder.addVarying('highp float', 'vClipCoefficient');
        builder.addVarying(`highp float[${rank}]`, 'vModelPosition');
        builder.setVertexMain(`
float modelPositionA[${rank}] = getVertexPosition0();
float modelPositionB[${rank}] = getVertexPosition1();
for (int i = 0; i < ${rank}; ++i) {
  vModelPosition[i] = mix(modelPositionA[i], modelPositionB[i], 0.5);
}
vClipCoefficient = getSubspaceClipCoefficient(vModelPosition);
vec3 centerViewport = (uObjectToViewport * vec4(projectModelVectorToSubspace(vModelPosition), 1.0)).xyz;
vec2 cornerViewport = centerViewport.xy + aCornerOffset * uSphereRadius;
gl_Position = uViewportToDevice * vec4(cornerViewport, 0.0, 1.0);
vCircleCoord = aCornerOffset;
${this.setPartIndex(builder)};
`);
        builder.setFragmentMain(`
if (dot(vCircleCoord, vCircleCoord) > 1.0) {
  discard;
}
vec4 color = vec4(vColor.rgb, vColor.a *0.6);
emitAnnotation(vec4(color.rgb, color.a * vClipCoefficient));
`);
      });
//   private endpointShaderGetter =
//       emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
//         const {rank} = this;
//         this.defineShader(builder);
//         this.circleShader.defineShader(builder, this.targetIsSliceView);
//         builder.addAttribute('highp uint', 'aEndpointIndex');
//         builder.addVarying(`highp float`, 'vClipCoefficient');
//         builder.setVertexMain(`
//   float modelPositionA[${rank}] = getVertexPosition0();
//   float modelPositionB[${rank}] = getVertexPosition1();
//   for (int i = 0; i < ${rank}; ++i) {
//     modelPosition[i] = mix(modelPositionA[i], modelPositionB[i], float(aEndpointIndex));
//   }
//   vClipCoefficient = getSubspaceClipCoefficient(modelPosition);
//   emitCircle(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPosition), 1.0));
//   ${this.setPartIndex(builder, 'aEndpointIndex + 1u')};
// `);
//         builder.setFragmentMain(`
//   vec4 borderColor = vec4(0.0, 0.0, 0.0, 1.0);
//   vec4 color = getCircleColor(vColor, borderColor);
//   color.a *= vClipCoefficient;
//   emitAnnotation(color);
// `);
//       });
  drawEdges(context: AnnotationRenderContext) {
    const shader = this.edgeShaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      this.lineShader.draw(shader, context.renderContext, /*lineWidth=*/ 1, 1.0, context.count);
    });
  }
  drawSpheres(context: AnnotationRenderContext) {
    const shader = this.sphereShaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      shader.gl.uniform1f('sphereRadius', 6.0);
      this.sphereHelper.draw(shader, context.count); 
    });
  }
   draw(context: AnnotationRenderContext & {renderContext: PerspectiveViewRenderContext}) {
    this.drawEdges(context);
    this.drawSpheres(context);
  }
}

/**
 * Polyline rendering for slice views
 */
class SliceViewPolylineRenderHelper extends BasePolylineRenderHelper {
  private lineShader = this.registerDisposer(new LineShader(this.gl, 1))
  private circleShader = this.registerDisposer(new CircleShader(this.gl, 2))
  private endpointIndexBuffer = 
    this.registerDisposer(getMemoizedBuffer(
      this.gl, WebGL2RenderingContext.ARRAY_BUFFER, getEndpointIndexArray)).value;
    // private quadHelper = this.registerDisposer(new QuadRenderHelper(this.gl, 1));
    // private squareCornersBuffer = getSquareCornersBuffer(this.gl, 0, -1, 1, 1, 1, 1);
    private edgeShaderGetter =
      emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
        const {rank} = this;
        this.defineShader(builder);
        this.lineShader.defineShader(builder);
        builder.addVarying(`highp float[${rank}]`, 'vModelPosition');
        builder.setVertexMain(`
float modelPositionA[${rank}] = getVertexPosition0();
float modelPositionB[${rank}] = getVertexPosition1();
for (int i = 0; i < ${rank}; ++i) {
  vModelPosition[i] = mix(modelPositionA[i], modelPositionB[i], getLineEndpointCoefficient());
}
emitLine(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionA), 1.0),
         uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionB), 1.0));
${this.setPartIndex(builder)};
`);
        builder.setFragmentMain(`
float clipCoefficient = getSubspaceClipCoefficient(vModelPosition);
emitAnnotation(vec4(vColor.rgb, vColor.a * getLineAlpha() *
                                ${this.getCrossSectionFadeFactor()} *
                                clipCoefficient));
`);
      });
  private endpointShaderGetter =
      emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
        const {rank} = this;
        this.defineShader(builder);
        this.circleShader.defineShader(builder, this.targetIsSliceView);
        builder.addAttribute('highp uint', 'aEndpointIndex');
        builder.addVarying('highp float', 'vClipCoefficient');
        builder.setVertexMain(`
float modelPositionA[${rank}] = getVertexPosition0();
float modelPositionB[${rank}] = getVertexPosition1();
for (int i = 0; i < ${rank}; ++i) {
  modelPosition[i] = mix(modelPositionA[i], modelPositionB[i], float(aEndpointIndex));
}
vClipCoefficient = getSubspaceClipCoefficient(modelPositionA);
emitCircle(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionA), 1.0));
${this.setPartIndex(builder, 'aEndpointIndex + 1u')};
`);
        builder.setFragmentMain(`S
vec4 borderColor = vec4(0.0, 0.0, 0.0, 1.0);
vec4 color = getCircleColor(vColor, borderColor);
color.a *= vClipCoefficient;
emitAnnotation(color);
`);
      });

//   private sphereShaderGetter =
//       emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
//         const {rank} = this;
//         this.defineShader(builder);
//         builder.addUniform('highp float', 'uSphereRadius');
//         builder.addAttribute('highp vec2', 'aCornerOffset');
//         builder.addVarying('highp float', 'vCircleCoord');
//         builder.addVarying('highp float', 'vClipCoefficient');
//         builder.addVarying(`highp float[${rank}]`, 'vModelPosition');
//         builder.setVertexMain(`
// float modelPositionA[${rank}] = getVertexPosition0();
// float modelPositionB[${rank}] = getVertexPosition1();
// for (int i = 0; i < ${rank}; ++i) {
//   modelPosition[i] = mix(modelPositionA[i], modelPositionB[i], float(aEndpointIndex));
// }
// vClipCoefficient = getSubspaceClipCoefficient(vModelPosition);
// vec3 centerViewport = (uObjectToViewport * vec4(projectModelVectorToSubspace(vModelPosition), 1.0)).xyz;
// vec2 cornerViewport = centerViewport.xy + aCornerOffset * uSphereRadius;
// vCircleCoord = aCornerOffset;
// ${this.setPartIndex(builder)};
// `);
//         builder.setFragmentMain(`
// if (dot(vCircleCoord, vCircleCoord) > 1.0) {
//   discard;
// }
// vec4 color = getCircleColor(vColor.rgb, vColor.a *0.6);
// emitAnnotation(vec4(color.rgb, color.a * vClipCoefficient));
// `);
//       });
  drawEdges(context: AnnotationRenderContext) {
    const shader = this.edgeShaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      this.lineShader.draw(shader, context.renderContext, /*lineWidth=*/ 1, 1.0, context.count);
    });
  }
  drawEndpoints(context: AnnotationRenderContext) {
    const shader = this.endpointShaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      const aEndpointIndex = shader.attribute('aEndpointIndex');
      this.endpointIndexBuffer.bindToVertexAttribI(
          aEndpointIndex, /*components=*/ 1,
          /*attributeType=*/ WebGL2RenderingContext.UNSIGNED_BYTE);
      this.circleShader.draw(
          shader, context.renderContext,
          {
            interiorRadiusInPixels: 6,
            borderWidthInPixels: 2,
            featherWidthInPixels: 1
          },
          context.count);
      shader.gl.disableVertexAttribArray(aEndpointIndex);
    });
  }

  draw(context: AnnotationRenderContext & {renderContext: SliceViewPanelRenderContext}) {
    this.drawEdges(context);
    this.drawEndpoints(context);
  }
}

registerAnnotationTypeRenderHandler<Polyline>(AnnotationType.POLYLINE, {
  sliceViewRenderHelper: SliceViewPolylineRenderHelper,
  perspectiveViewRenderHelper: PerspectivePolylineRenderHelper,
  pickIdsPerInstance: PICK_IDS_PER_INSTANCE,
  snapPosition: (position: Float32Array, data: ArrayBuffer, offset: number, partIndex: number) => {
    // Déterminer le rank à partir de la taille du buffer
    // data contient : [pointCount, mode, radius, spacing, ...points, ...color]
    const view = new Float32Array(data, offset);
    const pointCount = Math.floor(view[0]);
    const rank = position.length;
    
    // Vérifier quel point/endpoint on veut snapper
    if (partIndex === 0) {
      // Snapping du full object - trouver le point le plus proche
      let minDistance = Infinity;
      let closestPointIndex = 0;
      
      // Offset dans le buffer : 4 floats (pointCount, mode, radius, spacing) + points
      const pointsStartOffset = 4;
      
      for (let i = 0; i < pointCount; ++i) {
        const pointOffset = pointsStartOffset + i * rank;
        let distance = 0;
        
        for (let j = 0; j < rank; ++j) {
          const diff = view[pointOffset + j] - position[j];
          distance += diff * diff;
        }
        
        if (distance < minDistance) {
          minDistance = distance;
          closestPointIndex = i;
        }
      }
      
      // Copier le point le plus proche dans position
      const closestPointOffset = pointsStartOffset + closestPointIndex * rank;
      for (let j = 0; j < rank; ++j) {
        position[j] = view[closestPointOffset + j];
      }
    } else if (partIndex >= 1 && partIndex <= pointCount) {
      // Snapping d'un point spécifique (partIndex - 1 car l'index 0 est réservé au full object)
      const pointIndex = partIndex - 1;
      const pointOffset = 4 + pointIndex * rank;
      
      for (let j = 0; j < rank; ++j) {
        position[j] = view[pointOffset + j];
      }
    } else if (partIndex > pointCount + 1) {
      // Snapping d'une arête (segment entre deux points)
      const edgeIndex = partIndex - pointCount - 2;
      const point1Index = Math.floor(edgeIndex / 2);
      const point2Index = point1Index + 1;
      
      if (point2Index < pointCount) {
        // Projeter la position sur le segment [point1, point2]
        const point1Offset = 4 + point1Index * rank;
        const point2Offset = 4 + point2Index * rank;
        
        const point1 = new Float32Array(rank);
        const point2 = new Float32Array(rank);
        
        for (let j = 0; j < rank; ++j) {
          point1[j] = view[point1Offset + j];
          point2[j] = view[point2Offset + j];
        }
        
        // Utiliser projectPointToLineSegment (si disponible)
        projectPointToLineSegment(position, point1, point2, position);
      }
    }
  },
  getRepresentativePoint(out, ann: Polyline) {
    out.set(ann.points[0]);
  },
  updateViaRepresentativePoint(oldAnnotation: Polyline, position: Float32Array) {
    const rank = position.length;
    const offset = oldAnnotation.points[0];
    const delta = new Float32Array(rank);
    for (let i = 0; i < rank; ++i) {
      delta[i] = position[i] - offset[i];
    }
    return <Polyline>{
      ...oldAnnotation,
      points: oldAnnotation.points.map(point => {
        const newPoint = new Float32Array(rank);
        for (let i = 0; i < rank; ++i) {
          newPoint[i] = point[i] + delta[i];
        }
        return newPoint;
      }),
    }; 
  }
  }
);