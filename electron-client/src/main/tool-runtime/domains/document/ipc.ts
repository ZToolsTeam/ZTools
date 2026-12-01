import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import {
  DOCUMENT_DOMAIN_ID,
  DOCUMENT_PRIMITIVE_IDS,
  type DocumentPdfInspectResponse,
  type DocumentPdfRenderResponse,
  type DocumentPdfTransformResponse,
  type DocumentPrimitiveId
} from '../../../../contracts/tool-runtime/domains/document.js'
import type { ToolPrimitiveId } from '../../../../contracts/tool-runtime/registry.js'
import {
  enforceToolRuntimePermission,
  type ToolDomainRegistration,
  type ToolRuntimeCoreContext
} from '../../core/domain-types.js'
import type { DocumentDomainDriver } from './driver.js'
import {
  validateDocumentPdfInspectRequest,
  validateDocumentPdfRenderRequest,
  validateDocumentPdfTransformRequest
} from './policy.js'

function assertDocumentPrimitive(primitiveId: ToolPrimitiveId): DocumentPrimitiveId {
  if (
    primitiveId === DOCUMENT_PRIMITIVE_IDS.pdfInspect ||
    primitiveId === DOCUMENT_PRIMITIVE_IDS.pdfTransform ||
    primitiveId === DOCUMENT_PRIMITIVE_IDS.pdfRender
  ) {
    return primitiveId
  }
  throw new Error(`Unsupported document primitiveId: ${primitiveId}`)
}

/** 装配文档能力域 IPC 处理器与域级元数据清单 */
export function createDocumentDomainRegistration(
  core: ToolRuntimeCoreContext,
  driver: DocumentDomainDriver
): ToolDomainRegistration {
  const handleInspect = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<DocumentPdfInspectResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateDocumentPdfInspectRequest(params)
    const resolvedInput = await core.pathGuard.resolveSlot(validated.input, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })

    return core.tasks.runManagedTask(
      {
        primitiveId: DOCUMENT_PRIMITIVE_IDS.pdfInspect,
        caller,
        upstreamSignal: signal,
        autoCompleteIfProgressed: true
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.inspectPdf(
            {
              inputPath: resolvedInput.resolvedPath,
              ...(validated.password !== undefined ? { password: validated.password } : {}),
              extractText: validated.extractText === true,
              ...(validated.maxTextPages !== undefined ? { maxTextPages: validated.maxTextPages } : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  const handleTransform = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<DocumentPdfTransformResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateDocumentPdfTransformRequest(params)
    const resolvedInputs = await core.pathGuard.resolveSlots(validated.inputs, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })
    const resolvedOutput = await core.pathGuard.resolveSlot(validated.output, caller, {
      access: 'write',
      expectKind: 'file',
      allowMissing: true
    })

    return core.tasks.runManagedTask(
      {
        ...(validated.taskId !== undefined ? { requestedTaskId: validated.taskId } : {}),
        primitiveId: DOCUMENT_PRIMITIVE_IDS.pdfTransform,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.transformPdf(
            {
              taskId: task.taskId,
              operation: validated.operation,
              inputPaths: resolvedInputs.map((slot) => slot.resolvedPath),
              outputPath: resolvedOutput.resolvedPath,
              overwrite: validated.overwrite === true,
              ...(validated.pageRanges !== undefined ? { pageRanges: validated.pageRanges } : {}),
              ...(validated.pageOrder !== undefined ? { pageOrder: validated.pageOrder } : {}),
              ...(validated.rotateDegrees !== undefined ? { rotateDegrees: validated.rotateDegrees } : {}),
              ...(validated.userPassword !== undefined ? { userPassword: validated.userPassword } : {}),
              ...(validated.ownerPassword !== undefined ? { ownerPassword: validated.ownerPassword } : {}),
              ...(validated.password !== undefined ? { password: validated.password } : {}),
              ...(validated.watermarkText !== undefined ? { watermarkText: validated.watermarkText } : {}),
              ...(validated.watermarkOpacity !== undefined
                ? { watermarkOpacity: validated.watermarkOpacity }
                : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  const handleRender = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<DocumentPdfRenderResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateDocumentPdfRenderRequest(params)
    const resolvedInput = await core.pathGuard.resolveSlot(validated.input, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })
    const resolvedOutDir = await core.pathGuard.resolveSlot(validated.outputDir, caller, {
      access: 'write',
      expectKind: 'directory',
      allowMissing: true
    })

    return core.tasks.runManagedTask(
      {
        ...(validated.taskId !== undefined ? { requestedTaskId: validated.taskId } : {}),
        primitiveId: DOCUMENT_PRIMITIVE_IDS.pdfRender,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.renderPdf(
            {
              taskId: task.taskId,
              inputPath: resolvedInput.resolvedPath,
              outputDir: resolvedOutDir.resolvedPath,
              ...(validated.pages !== undefined ? { pages: validated.pages } : {}),
              dpi: validated.dpi ?? 150,
              format: validated.format ?? 'png',
              ...(validated.password !== undefined ? { password: validated.password } : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  return {
    domain: DOCUMENT_DOMAIN_ID,
    primitiveIds: [
      DOCUMENT_PRIMITIVE_IDS.pdfInspect,
      DOCUMENT_PRIMITIVE_IDS.pdfTransform,
      DOCUMENT_PRIMITIVE_IDS.pdfRender
    ],
    handlers: {
      tool_document_pdf_inspect: handleInspect,
      tool_document_pdf_transform: handleTransform,
      tool_document_pdf_render: handleRender
    },
    getCapabilityStatus: (primitiveId) => driver.getCapabilityStatus(assertDocumentPrimitive(primitiveId)),
    ensureCapability: (primitiveId, signal, onProgress) =>
      driver.ensureCapability(assertDocumentPrimitive(primitiveId), signal, onProgress),
    getOptionalExtensions: (primitiveId) =>
      driver.getOptionalExtensions(assertDocumentPrimitive(primitiveId)),
    getStaticToolIds: (primitiveId) => driver.getStaticToolIds(assertDocumentPrimitive(primitiveId)),
    ...(driver.stop ? { stop: () => driver.stop?.() } : {})
  }
}
