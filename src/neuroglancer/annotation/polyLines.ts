/**
 * @license
 * Copyright 2018 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @file Support for rendering polyline annotations.
 */

import { AnnotationType, Polyline } from './index';
import { AnnotationLayer } from 'neuroglancer/annotation/frontend'; 
import { AnnotationRenderContext, AnnotationRenderHelper, registerAnnotationTypeRenderHandler } from './type_handler';
import { tile2dArray } from '../util/array';
import { projectPointToLineSegment } from '../util/geom';
import { getMemoizedBuffer } from '../webgl/buffer';
import { CircleShader, VERTICES_PER_CIRCLE } from '../webgl/circles';
import { LineShader } from '../webgl/lines';
import { emitterDependentShaderGetter, ShaderBuilder, ShaderProgram } from '../webgl/shader';
import { defineVectorArrayVertexShaderInput } from '../webgl/shader_lib';
 

// const MAX_POINTS_PER_POLYLINE = 5;
// const FULL_OBJECT_PICK_OFFSET = 0;
// const ENDPOINTS_PICK_OFFSET = 1;
// const PICK_IDS_PER_INSTANCE = 1 + MAX_POINTS_PER_POLYLINE; 

const FULL_OBJECT_PICK_OFFSET = 0;
const ENDPOINTS_PICK_OFFSET = FULL_OBJECT_PICK_OFFSET + 1;
const PICK_IDS_PER_INSTANCE = ENDPOINTS_PICK_OFFSET + 2;
const MAX_POLY_VERTICES = 10000;

function getEndpointIndexArray() {
  return tile2dArray(
    new Uint8Array([0, 1]),
    /*majorDimension=*/ 1,
    /*minorTiles=*/ 1,
    /*majorTiles=*/ VERTICES_PER_CIRCLE
  );
}

class RenderHelper extends AnnotationRenderHelper {
  private lineShader = this.registerDisposer(new LineShader(this.gl, 1));
  private circleShader = this.registerDisposer(new CircleShader(this.gl, 2));

  defineShader(builder: ShaderBuilder) {
    super.defineShader(builder);
    // Position of endpoints in model coordinates.
    const { rank } = this;
    defineVectorArrayVertexShaderInput(builder, 'float', 'VertexPosition', rank, 2);
    
    // Add attribute for number of vertices in polyline
    builder.addAttribute('uint', 'aPolyLineNumVertices');
    builder.addAttribute('vec3', 'aColor');
    builder.addAttribute('vec3', 'aDirection');
    builder.addAttribute('float', 'aTortuosity');
    builder.addVarying('vec3', 'vColorCustom');
    builder.addVarying('vec3', 'vDirection');
    builder.addVarying('float', 'vTortuosity');
    builder.addVertexCode(`
uint getNumPolyVertices() { 
  return aPolyLineNumVertices & 0x7FFFFFFFu; 
}
uint getPolyLineEndpointType() { 
  return aPolyLineNumVertices >> 31u; 
}
`);
  }

  private edgeShaderGetter =
    emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
      const { rank } = this;
      this.defineShader(builder);
      this.lineShader.defineShader(builder);
      builder.addUniform('int', 'uColorMode');
      builder.addVarying(`highp float[${rank}]`, 'vModelPosition');
      builder.addAttribute('float', 'aSegmentIndex');
      builder.addVarying('float', 'vSegmentIndex');
      builder.setVertexMain(`
vColorCustom = aColor;
vDirection = aDirection;
vTortuosity = aTortuosity;
float modelPositionA[${rank}] = getVertexPosition0();
float modelPositionB[${rank}] = getVertexPosition1();
for (int i = 0; i < ${rank}; ++i) {
  vModelPosition[i] = mix(modelPositionA[i], modelPositionB[i], getLineEndpointCoefficient());
}
vSegmentIndex = aSegmentIndex;
emitLine(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionA), 1.0),
         uModelViewProjection * vec4(projectModelVectorToSubspace(modelPositionB), 1.0));
${this.setPartIndex(builder)};
`);
      builder.addFragmentCode(`
vec4 viridis(float x) {
  // Implémentation de la colormap viridis
  float r = x < 0.5 ? 4.0 * x * (1.0 - x) : 1.0 - 4.0 * (x - 0.5) * (1.0 - (x - 0.5));
  float g = x < 0.5 ? 1.0 : 1.0 - 4.0 * (x - 0.5) * (x - 0.5);
  float b = x < 0.5 ? 1.0 - 4.0 * x * x : 4.0 * (x - 0.5) * (x - 0.5);
  return vec4(r, g, b, 1.0);
}
// vec3 getColorForSegment(vec3 baseColor, vec3 direction, float tortuosity, int colorMode) {
//   if (colorMode == 0) return baseColor;
//   if (colorMode == 1) return normalize(direction);
//   if (colorMode == 2) return baseColor * (1.0 - min(tortuosity, 1.0));
//   return (baseColor + normalize(direction) + baseColor * (1.0 - min(tortuosity, 1.0))) / 3.0;
// }

vec3 getColorForSegment(vec3 baseColor, vec3 direction, float tortuosity, int colorMode) {
  if (colorMode == 0) {
    return baseColor; // Mode 'label'
  } else if (colorMode == 1) {
    return normalize(direction); // Mode 'direction'
  } else if (colorMode == 2) {
    float brightness = 1.0 - min(tortuosity, 1.0);
    return baseColor * brightness; // Mode 'tortuosity'
  } else if (colorMode == 3) {
    return vColor.rgb; // Default to vertex color if mode is unrecognized
  } else { return vColor.rgb; }
}
  `);
      builder.setFragmentMain(`
float clipCoefficient = getSubspaceClipCoefficient(vModelPosition);
vec4 segmentColor = viridis(vSegmentIndex / 255.0); // Normaliser l'index entre 0 et 1
// vec3 finalColor = mix(segmentColor, vColor.rgb, step(length(segmentColor), 0.001));
// emitAnnotation(vec4(segmentColor, vColor.a * getLineAlpha() *
//                                 ${this.getCrossSectionFadeFactor()} *
//                                 clipCoefficient));
// emitAnnotation(vec4(segmentColor.rgb, vColor.a * getLineAlpha() *
//                                 ${this.getCrossSectionFadeFactor()} *
//                                 clipCoefficient));
emitAnnotation(vec4(vColor.rgb, vColor.a * getLineAlpha() *
                                ${this.getCrossSectionFadeFactor()} *
                                clipCoefficient));
`);
    });

  private endpointIndexBuffer =
    this
      .registerDisposer(getMemoizedBuffer(
        this.gl, WebGL2RenderingContext.ARRAY_BUFFER, getEndpointIndexArray))
      .value;

  private endpointShaderGetter =
    emitterDependentShaderGetter(this, this.gl, (builder: ShaderBuilder) => {
      const { rank } = this;
      this.defineShader(builder);
      this.circleShader.defineShader(builder, this.targetIsSliceView);
      builder.addAttribute('highp uint', 'aEndpointIndex');
      builder.addVarying('highp float', 'vClipCoefficient');
      builder.setVertexMain(`
float modelPosition[${rank}] = getVertexPosition0();
float modelPositionB[${rank}] = getVertexPosition1();
for (int i = 0; i < ${rank}; ++i) {
  modelPosition[i] = mix(modelPosition[i], modelPositionB[i], float(aEndpointIndex));
}
vClipCoefficient = getSubspaceClipCoefficient(modelPosition);
emitCircle(uModelViewProjection * vec4(projectModelVectorToSubspace(modelPosition), 1.0));
${this.setPartIndex(builder, 'aEndpointIndex + 1u')};
`);
      builder.setFragmentMain(`
vec4 borderColor = vec4(0.0, 0.0, 0.0, 1.0);
vec4 color = getCircleColor(vColor, borderColor);
color.a *= vClipCoefficient;
emitAnnotation(color);
`);
    });

  enable(shader: ShaderProgram, context: AnnotationRenderContext, callback: () => void) {
    super.enable(shader, context, () => {
      const rank = this.rank;
      const stride = (rank * 2 + 3 + 1 + 3) * 4 // 2 points of rank floats + 3 floats for color
      const binder = shader.vertexShaderInputBinders['VertexPosition'];
      binder.enable(1);
      binder.bind(
        context.buffer.buffer!, WebGL2RenderingContext.FLOAT, /*normalized=*/ false,
        /*stride=*/ stride, context.bufferOffset);
      
      const colorOffset = (2 * rank) * 4;
      const colorAttrib = shader.attribute('aColor');
      this.gl.enableVertexAttribArray(colorAttrib);
      this.gl.vertexAttribPointer(colorAttrib, 3, this.gl.FLOAT,
        false, stride, colorOffset );

      const directionOffset = (2 * rank + 3) * 4;
      const directionAttrib = shader.attribute('aDirection');
      this.gl.enableVertexAttribArray(directionAttrib);
      this.gl.vertexAttribPointer(directionAttrib, 3, this.gl.FLOAT, 
        false, stride, directionOffset);

      const tortuosityOffset = (2 * rank + 3 ) * 4;
      const tortuosityAttrib = shader.attribute('aTortuosity');
      this.gl.enableVertexAttribArray(tortuosityAttrib);
      this.gl.vertexAttribPointer(tortuosityAttrib, 1, this.gl.FLOAT, 
        false, stride, tortuosityOffset);

      callback();
      binder.disable();
      this.gl.disableVertexAttribArray(colorAttrib);
      this.gl.disableVertexAttribArray(directionAttrib);
      this.gl.disableVertexAttribArray(tortuosityAttrib);
    });
  }

  drawEdges(context: AnnotationRenderContext) {
    const shader = this.edgeShaderGetter(context.renderContext.emitter);
    this.enable(shader, context, () => {
      const colorMode = context.annotationLayer.state.colorMode.value || 'default';
      const colorModeUniform = shader.uniform('uColorMode');

      this.gl.uniform1i(colorModeUniform, this.getColorModeIndex(colorMode));
      this.lineShader.draw(shader, context.renderContext, /*lineWidth=*/ 2, 1.0, context.count * MAX_POLY_VERTICES);
    });
    
  }

  private getColorModeIndex(mode: 'label' | 'direction' | 'tortuosity' | 'default'): number {
    switch (mode) {
      case 'default': return 3;
      case 'label': return 0;
      case 'direction': return 1;
      case 'tortuosity': return 2;
      default: return 3;
    }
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
        { interiorRadiusInPixels: 6, borderWidthInPixels: 2, featherWidthInPixels: 1 },
        context.count);
      shader.gl.disableVertexAttribArray(aEndpointIndex);
    });
  }

  draw(context: AnnotationRenderContext) {
    this.drawEdges(context);
    //this.drawEndpoints(context);
  }
}

function snapPositionToLine(position: Float32Array, endpoints: Float32Array) {
  const rank = position.length;
  projectPointToLineSegment(position, endpoints, endpoints.subarray(rank), position);
}

function snapPositionToEndpoint(
  position: Float32Array, endpoint: Float32Array) {
  const rank = position.length;
  for (let i = 0; i < rank; ++i) {
    position[i] = endpoint[i];
  }
}

function getPartIndexInfo(partIndex: number) {
  // Mod informs which part. It is 0 for the line, 1 for start, 2 for end
  const linePart = partIndex % PICK_IDS_PER_INSTANCE;
  // The floor of dividing by PICK_IDS_PER_INSTANCE gives the index
  const lineIndex = Math.floor(partIndex / PICK_IDS_PER_INSTANCE);
  const pointIndex = Math.max(lineIndex + (linePart - 1), 0);
  return { linePart, lineIndex, pointIndex };
}



registerAnnotationTypeRenderHandler<Polyline>(AnnotationType.POLYLINE, {
  sliceViewRenderHelper: RenderHelper,
  perspectiveViewRenderHelper: RenderHelper,
  pickIdsPerInstance: PICK_IDS_PER_INSTANCE,
//   defineShaderNoOpSetters(builder: ShaderBuilder) {
//     // Define no-op setters for shader attributes
//     builder.addVertexCode(`
// void setColor(vec4 color) {}
// void setLineWidth(float width) {}
// void setPointMarkerSize(float size) {}
// void setPointMarkerBorderWidth(float width) {}
// void setPointMarkerColor(vec4 color) {}
// void setPointMarkerBorderColor(vec4 color) {}
// `);
//   },
  snapPosition(position, data, offset, partIndex) {
    console.log("snapPosition called");
    const { linePart } = getPartIndexInfo(partIndex);
    const rank = position.length;
    const view = new Float32Array(data, offset);
    // const floatView = new Float32Array(data, offset);

    // First element is the number of vertices
    const numVertices = Math.floor(view[0]);
    // const numVertices = floatView[0];
    if (numVertices < 2) {
      return;
    }

    const pointsStartOffset = offset + 4; // Skip the count
    console.log({
      partIndex,
      linePart,
      numVertices
    });

    const baseIndex = 1;

    if (linePart === FULL_OBJECT_PICK_OFFSET) {
      // Snap to closest point on any segment
      let minDistance = Infinity;
      let closestPos = new Float32Array(rank);
      
      for (let i = 0; i < numVertices - 1; ++i) {
        const point1Offset = pointsStartOffset + i * rank * 4;
        const point2Offset = pointsStartOffset + (i + 1) * rank * 4;
        
        const point1 = new Float32Array(data, point1Offset, rank);
        const point2 = new Float32Array(data, point2Offset, rank);

        // const idx1 = baseIndex + i * rank;
        // const idx2 = baseIndex + (i + 1) * rank;

        // const point1 = floatView.subarray(idx1, idx1 + rank);
        // const point2 = floatView.subarray(idx2, idx2 + rank);
        
        //const testPos = new Float32Array(position);

        const testPos = new Float32Array(rank);
        for (let j = 0; j < rank; ++j) {
          testPos[j] = position[j];
        }
        
        projectPointToLineSegment(testPos, point1, point2, testPos);
        
        let distance = 0;
        for (let j = 0; j < rank; ++j) {
          const diff = testPos[j] - position[j];
          distance += diff * diff;
        }
        
        if (distance < minDistance) {
          minDistance = distance;
          closestPos = testPos;
        }
      }
      
      for (let i = 0; i < rank; ++i) {
        position[i] = closestPos[i];
      }
    } else if (linePart >= ENDPOINTS_PICK_OFFSET && linePart < ENDPOINTS_PICK_OFFSET + numVertices) {
      // Snap to endpoint
      const pointIndex = linePart - ENDPOINTS_PICK_OFFSET;
      if (pointIndex < 0 || pointIndex >= numVertices) {
        return;
      }
      const pointOffset = pointsStartOffset + pointIndex * rank * 4;
      const endpoint = new Float32Array(data, pointOffset, rank);
      snapPositionToEndpoint(position, endpoint);
    }
  },
  getRepresentativePoint(out, ann, partIndex) {
    const { pointIndex } = getPartIndexInfo(partIndex);
    out.set(ann.points[Math.min(pointIndex, ann.points.length - 1)]);
  },
  updateViaRepresentativePoint(oldAnnotation, position, partIndex) {
    const { linePart, pointIndex } = getPartIndexInfo(partIndex);
    const rank = position.length;
    
    if (linePart === FULL_OBJECT_PICK_OFFSET) {
      // Move all points by the delta
      const oldPoint = oldAnnotation.points[0];
      const delta = new Float32Array(rank);
      for (let i = 0; i < rank; ++i) {
        delta[i] = position[i] - oldPoint[i];
      }
      
      return {
        ...oldAnnotation,
        points: oldAnnotation.points.map(point => {
          const newPoint = new Float32Array(rank);
          for (let i = 0; i < rank; ++i) {
            newPoint[i] = point[i] + delta[i];
          }
          return newPoint;
        }),
      };
    } else {
      // Move single point
      const clampedIndex = Math.min(pointIndex, oldAnnotation.points.length - 1);
      const newPoints = oldAnnotation.points.map((p, i) =>
        i === clampedIndex ? new Float32Array(position) : p
      );
      
      return {
        ...oldAnnotation,
        points: newPoints,
      };
    }
  },
});