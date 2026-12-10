/**
 * Strict, zero-I/O wire contract between the DSH Host supervisor and a local
 * Desktop broker. Transport ownership and authorization policy live elsewhere.
 * @module @deepseek-ai/dsh-host-control-protocol
 */

export {
  parseHostSourceAnalysisOutput, matchHostSourceAnalysisOutput,
  parseHostCollaborationSourceTarget, parseHostCollaborationSourceDescriptor,
  parseHostCollaborationSourceSnapshot,
  parseHostCollaborationSourceSnapshotChunk,
  parseHostSourceAuthorityChallenge, parseHostSourceAuthorityAssertion, encodeHostSourceAuthorityPayload,
  parseHostCollaborationReferenceGrant, parseHostCollaborationReferenceTarget, parseHostReferenceAuthorityChallenge,
  parseHostCollaborationReferenceSelection, parseHostCollaborationReferenceCapture,
  parseHostCollaborationReferenceContentTarget, parseHostCollaborationReferenceContentChunk,
  parseHostReferenceAuthorityAssertion, encodeHostReferenceAuthorityPayload,
  parseHostRemoteSessionJson, parseHostCollaborationAnalysisCommand, parseHostCollaborationAnalysisResult,
  HOST_CONTROL_MAX_FRAME_BYTES,
  HostControlProtocolError,
  decodeHostControlFrame,
  encodeHostControlFrame,
  encodeHostInspectSignaturePayload,
  parseHostWorkspaceModelSelectionTarget, parseHostWorkspaceModelSelection,
  parseHostWorkspaceAuthorityChallenge, parseHostWorkspaceAuthorityAssertion, encodeHostWorkspaceAuthorityPayload,
  parseHostCollaborationArchiveStateChallenge, parseHostCollaborationArchiveStateAssertion,
  encodeHostCollaborationArchiveStatePayload, parseHostCollaborationArchiveStateTarget,
  parseHostCollaborationArchiveStateValue,
  parseHostGroupInputFenceChallenge, parseHostGroupInputFenceValue, parseHostGroupInputFenceAssertion, encodeHostGroupInputFencePayload,
  parseHostCollaborationArchiveIntentTarget, parseHostCollaborationArchiveIntentValue,
  parseHostCollaborationArchiveTransitionTarget, parseHostCollaborationArchiveTransitionResult,
  parseHostCollaborationRegistrationChallenge, parseHostCollaborationRegistrationAssertion,
  encodeHostCollaborationRegistrationSignaturePayload,
} from './codec.js'
export type { HostControlProtocolFailure } from './codec.js'
export { HOST_NATIVE_ROOM_PREPARATION_MAX_FRAME_BYTES, parseHostNativeRoomPreparationTarget, parseHostNativeRoomPreparationProof,
  parseHostNativeRoomPreparationOutcome, parseHostNativeRoomPreparationObservation,
  encodeHostNativeRoomPreparationProofPayload } from './native-room-preparation.ts'
export { parseHostNativeRoomBindingRead, parseHostNativeRoomPreparationWorkerRead,
  matchHostNativeRoomPreparationWorkerRead } from './native-room-preparation-worker.ts'
export type { HostNativeRoomBindingRead, HostNativeRoomPreparationWorkerRead } from './native-room-preparation-worker.ts'
export type { HostNativePreparationComputerId, HostNativeRoomPreparationTarget, HostNativeRoomPreparationObservation,
  HostNativeRoomPreparationOutput, HostNativeRoomPreparationProof, HostNativeRoomPreparationOutcome } from './native-room-preparation.ts'
export type { ProfileNativeRoomPreparationRequest, ProfileNativeRoomPreparationResult } from './types.ts'
export { parseHostNativeRoomRetirementCommand, parseHostNativeRoomRetirementTarget,
  parseHostNativeRoomRetirementReply, parseHostNativeRoomRetirementProof,
  encodeHostNativeRoomRetirementProofPayload } from './bound-bot-rooms.ts'
export type { HostNativeRoomRetirementCommand, HostNativeRoomRetirementTarget,
  HostNativeRoomRetirementReply, HostNativeRoomRetirementProof } from './bound-bot-rooms.ts'
export type { ProfileNativeRoomRetirementRequest, ProfileNativeRoomRetirementResult } from './types.ts'
export { parseHostBoundBotRoomsQuery, parseHostBoundBotRoomsRead, parseHostBoundBotRoomsTarget,
  parseHostBoundBotRoomsPage, parseHostBoundBotRoomsProof,
  parseHostBoundBotRoomsResult, encodeHostBoundBotRoomsProofPayload, parseHostNativeRoomProjectionTarget,
  parseHostNativeRoomProjectionProof, encodeHostNativeRoomProjectionProofPayload } from './bound-bot-rooms.ts'
export type { HostTwinGroupBindingId, HostTwinGroupBindingGeneration, HostBoundRoomBotId,
  HostBoundRoomId, HostBoundRoomCursor, HostRoomProjectionCommandId, HostBoundBotRoomsTarget,
  HostBoundBotRoomsQuery, HostBoundBotRoomsRead, HostBoundBotRoomsPage, HostBoundBotRoomsProof,
  HostBoundBotRoomsResult, HostRoomProjectionCommand,
  HostNativeRoomProjectionTarget, HostRoomProjectionReply, HostNativeRoomProjectionProof } from './bound-bot-rooms.ts'
export type { ProfileBoundBotRoomsRequest, ProfileBoundBotRoomsResult,
  ProfileNativeRoomProjectionRequest, ProfileNativeRoomProjectionResult } from './types.ts'
export { parseHostBotIdentity, parseHostBotIdentityV2, parseHostBotIdentityTarget,
  parseHostBotRosterPage, parseHostBotRosterTarget } from './bot-identity.js'
export type { HostBotIdentity, HostBotIdentityV2, HostBotRosterPage } from './bot-identity.js'
export { parseHostBotSessionTarget, parseHostBotSessionIdentity, parseHostAccountBotSessionIdentity } from './bot-session-identity.ts'
export type { HostBotSessionCoordinates, HostBotSessionBotId, HostBotSessionId, HostAccountBotSessionIdentity } from './bot-session-identity.ts'
export { parseHostTwinBindingOffer, encodeHostTwinBindingOffer,
  hostTwinBindingOfferDigest, hostTwinBindingCommandDigest } from './twin-binding-offer.ts'
export { createHostProjectOperationEvent, parseHostProjectOperationEvent,
  encodeHostProjectOperationEventPayload } from './project-operation-event.ts'
export type { HostProjectOperationEvent, HostProjectOperationContent, HostProjectOperationDependency,
  HostProjectOperationLocator, HostProjectOperationEventId, HostProjectOperationProjectId,
  HostProjectOperationReference, HostProjectOperationVersion, HostProjectOperationSequence } from './project-operation-event.ts'
export type { HostTwinBindingOffer, HostTwinBindingScope,
  HostTwinBindingOfferContext } from './twin-binding-offer.ts'
export { parseHostTwinBindingInput, parseHostTwinBindingDirective, parseHostTwinBindingAck,
  parseHostTwinBindingResult, encodeHostTwinBindingDirective, encodeHostTwinBindingAck,
  hostTwinBindingAckDigest } from './twin-binding.ts'
export type { HostTwinBindingInput, HostTwinBindingCommand, HostTwinBindingDirective,
  HostTwinBindingAck, HostTwinBindingPeer, HostTwinBindingResult } from './twin-binding.ts'
export { parseHostBotChatRequest, parseHostBotChat } from './bot-chat.ts'
export { parseHostBotRoomListRequest, parseHostBotRoomList } from './bot-room-list.ts'
export type { HostBotRoomListRequest, HostBotRoomList, HostBotRoomId } from './bot-room-list.ts'
export { parseHostBotRoomHistoryRequest, parseHostBotRoomHistory } from './bot-room-history.ts'
export type { HostBotRoomHistoryRequest, HostBotRoomHistory } from './bot-room-history.ts'
export { parseHostBotRoomDetailsRequest, parseHostBotRoomDetails } from './bot-room-details.ts'
export type { HostBotRoomDetailsRequest, HostBotRoomDetails } from './bot-room-details.ts'
export { parseHostBotChannelMirrorMutationRequest,
  parseHostBotChannelMirrorMutationReceipt } from './bot-channel-mirror-mutation.ts'
export type { HostBotChannelMirrorMutationRequest,
  HostBotChannelMirrorMutationReceipt } from './bot-channel-mirror-mutation.ts'
export { parseHostBotSettingsRequest, parseHostBotSettings } from './bot-settings.ts'
export type { HostBotSettingsRequest, HostBotSettings } from './bot-settings.ts'
export { parseHostBotMemoryRequest, parseHostBotMemory } from './bot-memory.ts'
export { parseHostBotRoomMemoryRequest, parseHostBotRoomMemory } from './bot-room-memory.ts'
export type { HostBotRoomMemoryRequest, HostBotRoomMemory, HostBotRoomMemoryEntry } from './bot-room-memory.ts'
export type { HostBotMemoryRequest, HostBotMemory, HostBotMemoryEntry } from './bot-memory.ts'
export { parseHostBotSchedulesRequest, parseHostBotSchedules } from './bot-schedules.ts'
export type { HostBotSchedulesRequest, HostBotSchedules, HostBotSchedule } from './bot-schedules.ts'
export { parseHostBotScheduleHistoryRequest, parseHostBotScheduleHistory } from './bot-schedule-history.ts'
export type { HostBotScheduleHistoryRequest, HostBotScheduleHistory } from './bot-schedule-history.ts'
export { parseHostBotAboutRequest, parseHostBotAbout } from './bot-about.ts'
export { parseHostBotUsageRequest, parseHostBotUsage } from './bot-usage.ts'
export type { HostBotUsageRequest, HostBotUsage, HostBotUsageRow } from './bot-usage.ts'
export { parseHostBotGeneralSettingsRequest, parseHostBotGeneralSettings,
  parseHostBotGeneralSettingsUpdateRequest, parseHostBotGeneralSettingsUpdateResult } from './bot-general-settings.ts'
export type { HostBotGeneralSettingsRequest, HostBotGeneralSettings,
  HostBotGeneralSettingsUpdateRequest, HostBotGeneralSettingsUpdateResult } from './bot-general-settings.ts'
export { parseHostBotProvidersRequest, parseHostBotProviders, parseHostBotProviderDiscovery,
  parseHostBotProvidersMutationRequest } from './bot-providers.ts'
export type { HostBotProvidersRequest, HostBotProviders, HostBotProviderDiscovery,
  HostBotProvidersMutationRequest } from './bot-providers.ts'
export { parseHostBotConnectorsRequest, parseHostBotConnectors,
  parseHostBotConnectorsMutationRequest } from './bot-connectors.ts'
export type { HostBotConnectorsRequest, HostBotConnectors,
  HostBotConnectorsMutationRequest } from './bot-connectors.ts'
export { parseHostBotFeedbackRequest, parseHostBotFeedback } from './bot-feedback.ts'
export type { HostBotFeedbackRequest, HostBotFeedback } from './bot-feedback.ts'
export { parseHostBotFeedbackLogRequest, parseHostBotFeedbackLogChunk } from './bot-feedback-log.ts'
export type { HostBotFeedbackLogRequest, HostBotFeedbackLogChunk } from './bot-feedback-log.ts'
export { parseHostBotFeedbackClearRequest } from './bot-feedback-clear.ts'
export type { HostBotFeedbackClearRequest } from './bot-feedback-clear.ts'
export { parseHostBotSecretsRequest, parseHostBotSecrets, parseHostBotSecretsMutationRequest } from './bot-secrets.ts'
export type { HostBotSecretsRequest, HostBotSecrets, HostBotSecretsMutationRequest } from './bot-secrets.ts'
export { parseHostBotCapabilitiesRequest, parseHostBotCapabilities,
  parseHostBotCapabilitiesMutationRequest } from './bot-capabilities.ts'
export type { HostBotCapabilitiesRequest, HostBotCapabilities,
  HostBotCapabilitiesMutationRequest } from './bot-capabilities.ts'
export type { HostBotAboutRequest, HostBotAbout } from './bot-about.ts'
export { parseHostBotScheduleMutationRequest, parseHostBotScheduleMutationReceipt } from './bot-schedule-mutation.ts'
export type { HostBotScheduleMutationRequest, HostBotScheduleMutationReceipt } from './bot-schedule-mutation.ts'
export { parseHostBotUpdateMutationRequest, parseHostBotUpdateMutationReceipt } from './bot-update-mutation.ts'
export type { HostBotUpdateMutationRequest, HostBotUpdateMutationReceipt } from './bot-update-mutation.ts'
export { parseHostBotMemoryMutationRequest, parseHostBotMemoryMutationReceipt } from './bot-memory-mutation.ts'
export type { HostBotMemoryMutationRequest, HostBotMemoryMutationReceipt } from './bot-memory-mutation.ts'
export { parseHostBotFoldersRequest, parseHostBotFolders } from './bot-folders.ts'
export type { HostBotFoldersRequest, HostBotFolders } from './bot-folders.ts'
export { parseHostBotAvatarRequest, parseHostBotAvatar } from './bot-avatar.ts'
export type { HostBotAvatarRequest, HostBotAvatarChunk } from './bot-avatar.ts'
export { parseHostBotAttachmentPreviewRequest, parseHostBotAttachmentPreview } from './bot-attachment-preview.ts'
export type { HostBotAttachmentPreviewRequest, HostBotAttachmentPreviewChunk } from './bot-attachment-preview.ts'
export { parseHostBotAttachmentDownloadOpenRequest, parseHostBotAttachmentDownloadOpen,
  parseHostBotAttachmentDownloadReadRequest, parseHostBotAttachmentDownloadChunk } from './bot-attachment-download.ts'
export type { HostBotAttachmentDownloadOpenRequest, HostBotAttachmentDownloadOpen,
  HostBotAttachmentDownloadReadRequest, HostBotAttachmentDownloadChunk } from './bot-attachment-download.ts'
export { parseHostBotAttachmentSubmission, parseHostBotAttachmentReceipt } from './bot-attachment-submission.ts'
export type { HostBotAttachmentSubmission, HostBotAttachmentReceipt } from './bot-attachment-submission.ts'
export { parseHostBotSettingsUpdateRequest, parseHostBotSettingsUpdateReceipt } from './bot-settings-update.ts'
export type { HostBotSettingsUpdateRequest, HostBotSettingsUpdateReceipt, HostBotSettingsUpdateChange } from './bot-settings-update.ts'
export { parseHostBotRoomCreateRequest, parseHostBotRoomDeleteRequest,
  parseHostBotRoomCreateReceipt, parseHostBotRoomDeleteReceipt } from './bot-room-lifecycle.ts'
export type { HostBotRoomCreateRequest, HostBotRoomDeleteRequest,
  HostBotRoomCreateReceipt, HostBotRoomDeleteReceipt } from './bot-room-lifecycle.ts'
export { parseHostBotRoomUpdateRequest, parseHostBotRoomUpdateReceipt } from './bot-room-update.ts'
export type { HostBotRoomUpdateRequest, HostBotRoomUpdateReceipt, HostBotRoomUpdateChange } from './bot-room-update.ts'
export { parseHostBotRoomSubmission, parseHostBotRoomReceipt } from './bot-room-submission.ts'
export type { HostBotRoomSubmission, HostBotRoomAttachment, HostBotRoomReceipt, HostBotRoomSubmissionId } from './bot-room-submission.ts'
export type { HostBotChatRequest, HostBotChat, HostBotChatId, HostBotChatSessionId } from './bot-chat.ts'
export { parseHostBotChatSubmission, parseHostBotChatReceipt } from './bot-chat-submission.ts'
export type { HostBotChatSubmission, HostBotChatReceipt, HostBotChatSubmissionId } from './bot-chat-submission.ts'
export type { ProfileBotIdentityRequest, ProfileBotIdentityResult,
  ProfileBotIdentityV2Request, ProfileBotIdentityV2Result,
  ProfileBotSessionIdentityRequest, ProfileBotSessionIdentityResult,
  ProfilePrivateTwinRequest, ProfilePrivateTwinResult,
  ProfileTwinBindingRequest, ProfileTwinBindingResult,
  ProfileBotRosterRequest, ProfileBotRosterResult,
  ProfileNativeRoomRequest, ProfileNativeRoomResult,
  ProfileNativeRoomOperationRequest, ProfileNativeRoomOperationResult,
  ProfileNativeAgentResultRequest, ProfileNativeAgentResultResult,
  ProfileBotGroupDeliverRequest, ProfileBotGroupDeliverResult,
  ProfileBotGroupStopRequest, ProfileBotGroupStopResult,
  ProfileBotGroupResultPageRequest, ProfileBotGroupResultPageResult,
  ProfileBotGroupResultAckRequest, ProfileBotGroupResultAckResult } from './types.js'
export { parseHostBotGroupCommand, parseHostBotGroupResponse,
  matchesHostBotGroupResponse, parseHostBotGroupPublicKeyring,
  parseHostBotGroupDeliveryInput, parseHostBotGroupStopInput } from './bot-group.js'
export type { HostBotGroupCommand, HostBotGroupResponse,
  HostBotGroupPublicKeyring, HostBotGroupDeliveryInput,
  HostBotGroupStopInput } from './bot-group.js'
export { parseHostBotGroupResultProof, encodeHostBotGroupResultProofPayload } from './bot-group-result-proof.js'
export { parseHostNativeRoomTarget, parseHostNativeRoomSource,
  parseHostNativeRoomAssertion, encodeHostNativeRoomAssertionPayload } from './native-room.js'
export type { HostNativeRoomSource, HostNativeRoomAssertion } from './native-room.js'
export { parseHostNativeRoomTurnAssertion,
  encodeHostNativeRoomTurnAssertionPayload } from './native-room-turn-assertion.js'
export type { HostNativeRoomTurnAssertion } from './native-room-turn-assertion.js'
export { parseHostNativeRoomCommand, parseHostNativeRoomReply,
  matchesHostNativeRoomReply, nativeAgentResultChunkFields } from './native-room-operations.js'
export type { HostNativeRoomCommand, HostNativeRoomReply } from './native-room-operations.js'
export { parseHostNativeAgentResultInput } from './native-agent-result.js'
export type { HostNativeAgentResultInput } from './native-agent-result.js'
export type { HostBotGroupResultProof } from './bot-group-result-proof.js'
export { encodeHostRootTextInput, parseHostRootTextContextReceipt, encodeHostRootTextContextPayload } from './root-text-context.js'
export type { HostRootTextContextReceipt } from './root-text-context.js'
export {
  parseHostCollaborationDeliveryChunk, parseHostCollaborationDeliveryCapsule,
  parseHostCollaborationDeliveryCommit, matchesHostCollaborationDeliveryCommit,
  parseHostCollaborationDeliveryReceipt, encodeHostCollaborationDeliveryReceiptPayload, parseHostCollaborationDeliveryResult,
} from './collaboration-delivery.js'
export type {
  HostCollaborationDeliveryChunk, HostCollaborationDeliveryCapsule, HostCollaborationDeliveryCommit,
  HostCollaborationDeliveryReceipt, HostCollaborationDeliveryResult,
} from './collaboration-delivery.js'
export { canonicalMigrationRecords, migrationProfileSelectorHash, migrationSemanticDigest } from './migration-canonical.js'
export { SKILLHUB_PROFILE_BINDING_DOMAIN, encodeSkillHubProfileBindingPayload } from './skillhub-profile-binding.js'
export {
  SKILLHUB_BOT_MESSAGE_ACTOR_SCHEMA, SKILLHUB_BOT_MESSAGE_ACTOR_AUDIENCE,
  SKILLHUB_BOT_MESSAGE_ACTOR_PURPOSE, SKILLHUB_BOT_MESSAGE_ACTOR_JWS_TYPE,
  parseSkillHubBotMessageActorInput, parseSkillHubBotMessageActorProtectedHeader,
  parseSkillHubBotMessageActorClaims, encodeSkillHubBotMessageActorClaims,
  matchesSkillHubBotMessageActorInput,
} from './skillhub-bot-message-actor.js'
export { SKILLHUB_PACKAGE_RECEIPT_DOMAIN, encodeSkillHubPackageReceiptPayload } from './skillhub-package-receipt.js'
export { SKILLHUB_EXECUTION_RECEIPT_DOMAIN, parseSkillHubExecutionReceipt,
  encodeSkillHubExecutionReceiptPayload } from './skillhub-execution-receipt.js'
export type { HostSkillHubExecutionReceipt } from './skillhub-execution-receipt.js'
export type { SkillHubProfileBindingPayload } from './skillhub-profile-binding.js'
export type { SkillHubBotMessageActorInput,
  SkillHubBotMessageActorClaims, SkillHubBotMessageActorProtectedHeader } from './skillhub-bot-message-actor.js'
export type { CanonicalMigrationRecord } from './migration-canonical.js'
export type {
  ProfileCollaborationDeliveryRequest, ProfileCollaborationDeliveryResult,
  HostExtensionPlanId, HostExtensionOperationId, HostExtensionKind, HostExtensionCommand, HostExtensionResponse,
  ProfileExtensionsRequest, ProfileExtensionsResult,
  HostRemoteSessionCommand, HostRemoteSessionControlProof, HostRemoteSessionJson,
  ProfileRemoteSessionRequest, ProfileRemoteSessionResult,
  ProfileRemoteUiReadRequest, ProfileRemoteUiReadResult,
  ProfileRemoteUiStreamCommand, ProfileRemoteUiStreamRequest, ProfileRemoteUiStreamResult,
  ProfileModelClaimInventoryRequest, ProfileModelClaimInventoryResult,
  ProfileModelClaimConfirmRequest, ProfileModelClaimConfirmResult,
  ProfileModelClaimApplyRequest, ProfileModelClaimApplyResult,
  ProfileModelClaimRecoveryProof, ProfileModelClaimRecoveryStatusRequest, ProfileModelClaimRecoveryStatusResult,
  ProfileModelClaimRecoveryInventoryRequest, ProfileModelClaimRecoveryInventoryResult,
  ProfileModelClaimRestoreRequest, ProfileModelClaimRestoreResult,
  ProfileModelClaimRetryRequest, ProfileModelClaimRetryResult,
  HostSourceAnalysisOutput, HostCollaborationAnalysisCommand, HostCollaborationAnalysisResult,
  ProfileCollaborationAnalysisRequest, ProfileCollaborationAnalysisResult,
  HostCollaborationSourceTarget, HostCollaborationSourceDescriptor,
  HostCollaborationSourceSnapshot, ProfileSourceSnapshotRequest, ProfileSourceSnapshotResult,
  HostSourceAuthorityChallenge, HostSourceAuthorityAssertion, ProfileSourceAuthorityRequest, ProfileSourceAuthorityResult,
  HostCollaborationReferenceGrant, HostCollaborationReferenceTarget, HostReferenceAuthorityChallenge, HostReferenceAuthorityAssertion,
  ProfileReferenceAuthorityRequest, ProfileReferenceAuthorityResult,
  HostCollaborationReferenceSelection, HostCollaborationReferenceCapture,
  HostCollaborationReferenceRequestId, HostCollaborationMentionId,
  HostCollaborationReferenceContentTarget, HostCollaborationReferenceContentChunk,
  ProfileReferenceContentRequest, ProfileReferenceContentResult,
  ProfileReferenceCaptureRequest, ProfileReferenceCaptureResult,
  HostControlCapability,
  HostControlClientInstanceId,
  HostControlCorrelationId,
  HostControlErrorCode,
  HostControlErrorFrame,
  HostControlFrame,
  HostControlJti,
  HostControlNonce,
  HostControlPublicKey,
  HostControlProtocolVersion,
  HostControlRequestId,
  HostControlSha256,
  HostControlSignature,
  HostAccountBindingHandle,
  HostAuthorityEnvironmentId,
  HostAuthorizedParams,
  HostProfileId,
  HostViewLeaseId,
  HostViewActivationHandle,
  HostInspectRequest,
  HostInspectResult,
  ProfileOpenRequest,
  ProfileSkillHubBindingRequest,
  ProfileSkillHubBindingResult,
  ProfileSkillHubBotMessageActorRequest,
  ProfileSkillHubBotMessageActorResult,
  HostSkillHubPackagePlan,
  ProfileSkillHubPackageChunkRequest,
  ProfileSkillHubPackageChunkResult,
  HostSkillHubPackageSignedReceipt,
  ProfileSkillHubPackageRequest,
  ProfileSkillHubPackageResult,
  HostSkillHubPackageSnapshotTarget,
  ProfileSkillHubPackageSnapshotRequest,
  ProfileSkillHubPackageSnapshotResult,
  HostSkillHubExecutionReport,
  ProfileSkillHubExecutionReceiptRequest,
  ProfileSkillHubExecutionReceiptResult,
  HostSkillHubClockAnchorId, HostSkillHubClockWitnessValue, HostSkillHubClockWitnessCommand,
  ProfileSkillHubClockWitnessRequest, ProfileSkillHubClockWitnessResult,
  ProfileSkillHubClockV2Request, ProfileSkillHubClockV2Result, HostSkillHubClockV2Command,
  ProfileOpenResult,
  ProfileViewActivateRequest,
  ProfileViewActivateResult,
  HostWorkspaceModelSelectionTarget, HostWorkspaceModelSelection,
  ProfileWorkspaceModelSelectionRequest, ProfileWorkspaceModelSelectionResult,
  HostWorkspaceAuthorityChallenge, HostWorkspaceAuthorityAssertion, ProfileWorkspaceAuthorityRequest, ProfileWorkspaceAuthorityResult,
  HostCollaborationArchiveStateChallenge, HostCollaborationArchiveStateAssertion,
  HostGroupInputFenceChallenge, HostGroupInputFenceValue, HostGroupInputFenceAssertion,
  ProfileGroupInputFenceRequest, ProfileGroupInputFenceResult,
  HostCollaborationArchiveStateTarget, HostCollaborationArchiveStateValue,
  ProfileCollaborationArchiveStateRequest, ProfileCollaborationArchiveStateResult,
  HostCollaborationArchiveIntentTarget, HostCollaborationArchiveIntentValue,
  ProfileCollaborationArchiveIntentRequest, ProfileCollaborationArchiveIntentResult,
  HostCollaborationArchiveTransitionTarget, HostCollaborationArchiveTransitionResult,
  ProfileCollaborationArchiveTransitionRequest, ProfileCollaborationArchiveTransitionResult,
  HostCollaborationRegistrationChallenge, HostCollaborationRegistrationAssertion,
  ProfileCollaborationRegistrationRequest, ProfileCollaborationRegistrationResult,
  ProfileModelTextRequest,
  ProfileModelTextResult,
  ProfileLeaseCloseRequest,
  ProfileLeaseCloseResult,
  ProfileStatusRequest,
  ProfileStatusResult,
  ProfileWorkbenchSessionSourceRequest,
  ProfileWorkbenchSessionSourceResult,
  ProfileWorkbenchPortableSettingsRequest,
  ProfileWorkbenchPortableSettingsResult,
  ProfileWorkbenchPluginStateRequest,
  ProfileWorkbenchPluginStateResult,
  ProfileWorkbenchSkillSourceRequest,
  ProfileWorkbenchSkillSourceResult,
  ProfileWorkbenchSkillResourcesRequest,
  ProfileWorkbenchSkillResourcesResult,
  ProfileWorkbenchSkillInstallRequest,
  ProfileWorkbenchSkillInstallResult,
  ProfileEnsureRequest,
  ProfileEnsureResult,
  ProfileRestoreRequest,
  ProfileRestoreResult,
  ProfileBootstrapLocalRequest,
  ProfileBootstrapLocalResult,
  ProfileRestoreLocalRequest,
  ProfileRestoreLocalResult,
  ProfileOpenLocalRequest,
  ProfileOpenLocalResult,
  MigrationExportBeginRequest,
  MigrationExportBeginResult,
  MigrationExportInventoryRequest,
  MigrationExportInventoryResult,
  MigrationExportReadRequest,
  MigrationExportReadResult,
  MigrationExportRecord,
  HostMigrationTransferId,
  HostMigrationImportId,
  HostMigrationSourceAuthority,
  HostRecoveryCandidateId,
  HostRecoveryOperationId,
  ProfileRecoveryInspectRequest,
  ProfileRecoveryInspectResult,
  ProfileRecoverOfflineAccountRequest,
  ProfileRecoverOfflineAccountResult,
  ProfileOpenOfflineAccountRequest,
  ProfileOpenOfflineAccountResult,
  ProfileRecoveryStatusRequest,
  ProfileRecoveryStatusResult,
  MigrationExistingSourceInventoryRequest,
  MigrationExistingSourceInventoryResult,
  MigrationImportStageRequest,
  MigrationImportStageResult,
  MigrationImportStatusRequest,
  MigrationImportStatusResult,
  MigrationImportVerifyRequest,
  MigrationImportVerifyResult,
  MigrationImportCommitRequest,
  MigrationImportCommitResult,
  MigrationImportAbortRequest,
  MigrationImportAbortResult,
  HostInstanceId,
  InstallationId,
} from './types.js'

export { parseHostCollaborationAnalysisReceipt, encodeHostCollaborationAnalysisReceiptPayload } from './collaboration-analysis-receipt.js'
export type { HostCollaborationAnalysisReceipt } from './types.js'
export { parseHostRootAuthorityChallenge, parseHostRootAuthorityAssertion, encodeHostRootAuthorityPayload } from './root-authority.ts'
export type { HostRootAuthorityChallenge, HostRootAuthorityAssertion } from './root-authority.ts'

export { parseHostRootSubmissionTarget, parseHostRootSubmissionDescriptor } from './root-authority.ts'
export type { HostRootSubmissionTarget, HostRootSubmissionDescriptor } from './root-authority.ts'
export type { ProfileRootAuthorityRequest, ProfileRootAuthorityResult } from './types.ts'

export { parseHostRootAdmissionReceipt, parseHostRootJournalCommand, parseHostRootJournalMetadata } from './root-authority.ts'
export type { HostRootAdmissionReceipt, HostRootJournalCommand, HostRootJournalMetadata } from './root-authority.ts'
export type { ProfileRootJournalRequest, ProfileRootJournalResult } from './types.ts'
export { matchHostRootJournalMetadata } from './root-authority.ts'

export { parseHostRootAnalysisInput } from './root-authority.ts'
export type { HostRootAnalysisInput } from './root-authority.ts'
export { parseHostRootAnalysisOutput, matchHostRootAnalysisOutput } from './root-analysis-output.ts'
export { parseHostRootAnalysisDiagnostic, matchHostRootAnalysisDiagnostic } from './root-analysis-diagnostic.ts'
export type { HostRootAnalysisDiagnostic, HostRootDiagnosticAttemptId, HostRootDiagnosticProviderId, HostRootDiagnosticModelId } from './root-analysis-diagnostic.ts'
export type { HostRootAnalysisOutput, HostSavedAnalysisDispatch, HostRootAnalysisPlanId, HostRootAnalysisAttemptId } from './root-analysis-output.ts'

export { parseHostRootPlanningAttemptAuthorityChallenge, parseHostRootPlanningAttemptAuthorityAssertion, encodeHostRootPlanningAttemptAuthorityPayload } from './root-planning-attempt-authority.ts'
export type { HostRootPlanningAttemptAuthorityChallenge, HostRootPlanningAttemptAuthorityAssertion, HostRootPlanningModelSnapshot } from './root-planning-attempt-authority.ts'
export type { ProfileRootPlanningAttemptAuthorityRequest, ProfileRootPlanningAttemptAuthorityResult } from './types.ts'
export { matchHostRootPlanningAttemptDescriptor } from './root-planning-attempt-authority.ts'
export type { HostRootPlanningAttemptDescriptor } from './root-planning-attempt-authority.ts'
export { parseHostRootPlanningAttemptDescriptor } from './root-planning-attempt-authority.ts'
export { matchHostRootPlanningAttemptTarget } from './root-planning-attempt-authority.ts'

export { parseHostRootPlanningEvidence, matchHostRootPlanningEvidence } from './root-planning-evidence.ts'
export type { HostRootPlanningEvidence } from './root-planning-evidence.ts'

export { parseHostCollaborationConsumptionReceipt, encodeHostCollaborationConsumptionReceiptPayload } from './collaboration-consumption.js'
export type { HostCollaborationConsumptionReceipt, HostCollaborationConsumptionCommit } from './collaboration-consumption.js'

export { parseHostCollaborationContinuationReceipt, encodeHostCollaborationContinuationReceiptPayload } from './collaboration-continuation.js'
export type { HostCollaborationContinuationReceipt, HostCollaborationContinuationCommit } from './collaboration-continuation.js'

export { parseRecoveryDescriptor, parseRecoveryDescribeInput, parseRecoveryValidateInput,
  parseRecoveryValidation, encodeRecoveryDescriptorPayload } from './recovery-materials.ts'
export type { RecoveryProfileKeyHandle, RecoveryDescriptor, RecoveryDescribeInput,
  RecoveryValidateInput, RecoveryValidation } from './recovery-materials.ts'
export type { ProfileRecoveryMaterialsDescribeRequest, ProfileRecoveryMaterialsDescribeResult,
  ProfileRecoveryMaterialsValidateRequest, ProfileRecoveryMaterialsValidateResult } from './types.ts'

export { parseWorkbenchReadPayload, parseWorkbenchChangesPayload } from './workbench-read.js'
export type { WorkbenchReadPayload, WorkbenchReadEndpoint, WorkbenchChangesPayload } from './workbench-read.js'

export { parseWorkbenchSettingsWrite } from './workbench-settings.js'
export type { WorkbenchSettingsWrite, WorkbenchSettingsJson } from './workbench-settings.js'
export { parseWorkbenchPortableSettings } from './workbench-portable-settings.js'
export type { WorkbenchPortableSettings } from './workbench-portable-settings.js'
export { parseWorkbenchPluginPin, parseWorkbenchPluginState } from './workbench-plugin-state.js'
export type { WorkbenchPluginPin, WorkbenchPluginState } from './workbench-plugin-state.js'
export { workbenchSkillLocation, WORKBENCH_SKILL_MAX_ENTRIES, WORKBENCH_SKILL_MAX_MARKDOWN_BYTES } from './workbench-skill-source.js'
export type { WorkbenchSkillEntry, WorkbenchSkillSelection, WorkbenchSkillSource } from './workbench-skill-source.js'
export { workbenchSkillResourcePath, WORKBENCH_SKILL_RESOURCE_MAX_ENTRIES,
  WORKBENCH_SKILL_RESOURCE_MAX_BYTES, WORKBENCH_SKILL_RESOURCE_CHUNK_BYTES } from './workbench-skill-resources.js'
export type { WorkbenchSkillResource, WorkbenchSkillResourceRead, WorkbenchSkillResources } from './workbench-skill-resources.js'

export { parseWorkbenchCredentialWrite } from './workbench-credentials.js'
export type { WorkbenchCredentialWrite } from './workbench-credentials.js'

export { parseWorkbenchTerminalRequest, parseWorkbenchTerminalStreamPayload } from './workbench-terminal.js'
export type { WorkbenchTerminalRequest, WorkbenchTerminalStreamPayload } from './workbench-terminal.js'

export { parseHostOperationOriginResult, parseHostOperationOriginCommand,
  parseHostOperationOriginObservation, parseHostOperationOriginAttribution,
  encodeHostOperationOriginObservation, encodeHostOperationOriginAttribution, hostOperationOriginReference } from './project-operation-origin.ts'
export type { HostOperationOriginCommand, HostOperationOriginObservation, HostOperationOriginAttribution, HostOperationOriginPair } from './project-operation-origin.ts'

export { parseHostProjectMemoryCheckpoint, parseHostProjectMemoryDirective, parseHostProjectMemorySourceProof,
  parseHostProjectMemoryProjectionProof,
  parseHostProjectMemoryHostAck, parseHostProjectMemoryReceipt, encodeHostProjectMemoryDirective,
  encodeHostProjectMemorySourceProof, encodeHostProjectMemoryProjectionProof, encodeHostProjectMemoryHostAck,
  encodeHostProjectMemoryReceipt, hostProjectMemoryDirectiveDigest, hostProjectMemorySourceProofDigest,
  hostProjectMemoryHostAckDigest, hostProjectMemoryReceiptDigest } from './project-operation-memory.ts'
export type { HostProjectMemoryOperation, HostProjectMemoryReadOperation, HostProjectMemoryCheckpoint, HostProjectMemoryPeer,
  HostProjectMemoryDirective, HostProjectMemorySourceProof, HostProjectMemoryMaterialVersion, HostProjectMemoryProjectionProof,
  HostProjectMemoryHostAck, HostProjectMemoryDisposition, HostProjectMemoryReceipt } from './project-operation-memory.ts'
export { parseHostProjectMemoryCommand, parseHostProjectMemoryRequest, hostProjectMemoryQueryDigest,
  hostProjectMemoryCommandDigest, hostProjectMemoryBatchDigest, hostProjectMemoryRecipientDigest } from './project-operation-memory-command.ts'
export type { HostProjectMemoryCommands, HostProjectMemoryStage, HostProjectMemoryCommand, HostProjectMemoryRequest } from './project-operation-memory-command.ts'
export { parseHostProjectMemoryReadResult, parseHostProjectMemoryReadEnvelope, parseHostProjectMemoryResponse,
  hostProjectMemoryReadResultDigest,
  parseHostProjectMemoryFinalizeResult, parseHostProjectMemoryReceiptResult } from './project-operation-read-result.ts'
export type { HostProjectMemoryCoverage, HostProjectMemoryReadResults, HostProjectMemoryReadResult, HostProjectMemoryReadEnvelope,
  HostProjectMemoryFinalizeResult, HostProjectMemoryReceiptResult } from './project-operation-read-result.ts'
export { HOST_PROJECT_MEMORY_AUDIENCE, parseHostProjectMemoryEnvironment, parseHostProjectMemoryEnvironments } from './project-operation-memory-environment.ts'
export type { HostProjectMemoryEnvironment } from './project-operation-memory-environment.ts'

export { parseHostProjectMemoryJson } from './project-operation-memory-json.ts'

// REQ-20261031-0006 / Task26690: independent task-control wire contracts.
export { HOST_TASK_COORDINATION_AUDIENCE, parseHostTaskCoordinationScope, hostTaskCoordinationScopeDigest, hostTaskCoordinationFloorDigest, hostTaskCoordinationCommandDigest, parseHostTaskCoordinationDirective, encodeHostTaskCoordinationDirective, hostTaskCoordinationDirectiveDigest, parseHostTaskCoordinationInput, parseHostTaskCoordinationFenceAck, encodeHostTaskCoordinationFenceAck, parseHostTaskCoordinationObservation, encodeHostTaskCoordinationObservation, parseHostTaskCoordinationReply, hostTaskCoordinationInventoryDigest } from './task-coordination.ts'
export type { HostTaskCoordinationId, HostTaskCoordinationVersion, HostTaskCoordinationPeer, HostTaskCoordinationScope, HostTaskCoordinationCommands, HostTaskCoordinationDirective, HostTaskCoordinationInput, HostTaskCoordinationFenceAck, HostTaskCoordinationInventoryItem, HostTaskCoordinationObservation, HostTaskCoordinationReply } from './task-coordination.ts'
export { parseHostTaskCoordinationEnvironment, parseHostTaskCoordinationEnvironments } from './task-coordination-environment.ts'
export type { HostTaskCoordinationEnvironment } from './task-coordination-environment.ts'

// REQ-20261031-0006 / Task26692: private original runtime-entry byte contracts.
export { RUNTIME_ENTRY_CONTRACT, RUNTIME_ENTRY_SOURCE_KINDS, RUNTIME_ENTRY_DECISIONS, RUNTIME_ENTRY_FIELDS, parseRuntimeEntryBinding, parseRuntimeEntryReceipt, parseRuntimeEntryManifest, parseRuntimeEntrySourceEventMapping, parseRuntimeEntryObservation, parseRuntimeEntryAttribution, encodeRuntimeEntryBinding, encodeRuntimeEntryReceipt, encodeRuntimeEntryManifest, encodeRuntimeEntrySourceEventMapping, encodeRuntimeEntryObservation, encodeRuntimeEntryAttribution, runtimeEntryBindingDigest, runtimeEntryReceiptDigest, runtimeEntryManifestDigest, runtimeEntrySourceEventMappingDigest, runtimeEntryObservationDigest, runtimeEntryAttributionDigest, runtimeEntryEffectDigest, runtimeEntryReadbackDigest } from './project-operation-runtime-entry.ts'
export type { RuntimeEntryWireId, RuntimeEntryWireSequence, RuntimeEntryBinding, RuntimeEntryReceipt, RuntimeEntryManifest, RuntimeEntrySourceEventMapping, RuntimeEntryObservation, RuntimeEntryAttribution } from './project-operation-runtime-entry.ts'

export { RUNTIME_ENTRY_METADATA_AUTHORIZATION_PURPOSE, parseRuntimeEntryConsumerGrantMetadata,
  parseRuntimeEntryMetadataAuthorization, encodeRuntimeEntryMetadataAuthorization, parseRuntimeEntryConsumerGrant,
} from './runtime-entry-metadata-authorization.ts'
export type { RuntimeEntryConsumerGrantMetadata, RuntimeEntryMetadataAuthorization, RuntimeEntryConsumerGrant,
} from './runtime-entry-metadata-authorization.ts'
export { parseRuntimeEntryAnalysisCommand, parseRuntimeEntryOriginCommand, parseRuntimeEntryOriginResult } from './runtime-entry-carrier.ts'
export type { RuntimeEntryAnalysisCommand, RuntimeEntryOriginCommand, RuntimeEntryOriginResult } from './runtime-entry-carrier.ts'

export { parseHostRuntimeEntryOriginsConfiguration, parseHostRuntimeEntryOriginsJson } from './runtime-entry-bootstrap.ts'
export type { HostRuntimeEntryOriginsConfiguration } from './runtime-entry-bootstrap.ts'

export { parseHostBotDeleteRequest, parseHostBotDeleteReceipt } from './bot-delete.ts'
export type { HostBotDeleteRequest, HostBotDeleteReceipt } from './bot-delete.ts'
export { parseHostBotDuplicateRequest, parseHostBotDuplicateReceipt } from './bot-duplicate.ts'
export type { HostBotDuplicateRequest, HostBotDuplicateReceipt } from './bot-duplicate.ts'
export { parseHostBotCreateRequest, parseHostBotCreateReceipt } from './bot-create.ts'
export type { HostBotCreateRequest, HostBotCreateReceipt } from './bot-create.ts'
export { parseHostPrivateTwinCommand, parseHostPrivateTwinMainBot, parseHostPrivateTwinProjectRole, parseHostPrivateTwinResult,
  PRIVATE_TWIN_NATIVE_SNAPSHOT_BYTES, PRIVATE_TWIN_WORKBENCH_PRESET,
  PRIVATE_TWIN_CONTROL_CHUNK_BYTES,
  PRIVATE_TWIN_CONTROL_REQUEST_BYTES, PRIVATE_TWIN_CONTROL_RESULT_BYTES, PRIVATE_TWIN_EXECUTION_RESULT_BYTES } from './private-twin.ts'
export type { HostPrivateTwinCommand, HostPrivateTwinMainBot, HostPrivateTwinProjectRole, HostPrivateTwinResult } from './private-twin.ts'

export type { WorkbenchSkillInstallCommand, WorkbenchSkillInstallResult } from './workbench-skill-install.js'
