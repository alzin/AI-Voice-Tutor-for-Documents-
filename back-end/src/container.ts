import type { DataSource } from "typeorm";

import { DeleteDocumentUseCase } from "@/application/use-cases/documents/delete-document.use-case";
import { EndLessonSessionUseCase } from "@/application/use-cases/documents/end-lesson-session.use-case";
import { GetDocumentUseCase } from "@/application/use-cases/documents/get-document.use-case";
import { ListDocumentsUseCase } from "@/application/use-cases/documents/list-documents.use-case";
import { CreateUploadUrlUseCase } from "@/application/use-cases/documents/create-upload-url.use-case";
import { RegisterUploadUseCase } from "@/application/use-cases/documents/register-upload.use-case";
import { LoadLessonPagesUseCase } from "@/application/use-cases/documents/load-lesson-pages.use-case";
import { PrepareLessonPagesUseCase } from "@/application/use-cases/documents/prepare-lesson-pages.use-case";
import { ExtractDocumentPagesUseCase } from "@/application/use-cases/documents/extract-document-pages.use-case";
import { RunExtractionJobUseCase } from "@/application/use-cases/documents/run-extraction-job.use-case";
import { DocumentPagesStore } from "@/application/services/document-pages-store";
import { ExtractionLease } from "@/application/services/extraction-lease";
import { PageExtractionDriver } from "@/application/services/page-extraction-driver";
import { PageExtractionWatcher } from "@/application/services/page-extraction-watcher";
import { StreamChatUseCase } from "@/application/use-cases/chat/stream-chat.use-case";
import { TranscribeAudioUseCase } from "@/application/use-cases/transcription/transcribe-audio.use-case";
import { CostTracker } from "@/application/services/cost-tracker";
import { GetGoogleAuthUrlUseCase } from "@/application/use-cases/auth/get-google-auth-url.use-case";
import { AuthenticateWithGoogleUseCase } from "@/application/use-cases/auth/authenticate-with-google.use-case";
import { RefreshSessionUseCase } from "@/application/use-cases/auth/refresh-session.use-case";
import { GetCurrentUserUseCase } from "@/application/use-cases/auth/get-current-user.use-case";

import { CitationResolver } from "@/domain/logic/citation/citation-resolver";
import { TextNormalizer } from "@/domain/logic/citation/text-normalizer";
import { TokenSimilarity } from "@/domain/logic/citation/token-similarity";
import { QuoteLocator } from "@/domain/logic/citation/quote-locator";
import { DocumentReferenceFactory } from "@/domain/logic/citation/document-reference-factory";
import { ReferenceSelector } from "@/domain/logic/citation/reference-selector";
import { LearnerQuestionExtractor } from "@/domain/logic/question/learner-question-extractor";
import { UploadValidator } from "@/domain/logic/upload-validator";
import { GhostscriptPdfCompressor } from "@/infrastructure/services/pdf/ghostscript-pdf-compressor";
import { DocumentFileUrlSigner } from "@/domain/logic/document-file-url";
import { FileNaming } from "@/domain/logic/file-naming";
import { ChatHistorySanitizer } from "@/domain/logic/chat-history-sanitizer";
import { CostCalculator } from "@/domain/logic/cost/cost-calculator";
import { ReadingOrderBuilder } from "@/domain/logic/pdf/reading-order-builder";
import { ScriptDirection } from "@/domain/logic/pdf/script-direction";
import { OcrScriptDetector } from "@/domain/logic/pdf/ocr-script-detector";
import { RtlVisualOrderConverter } from "@/domain/logic/pdf/rtl-visual-order-converter";

import { initializeDatabase } from "@/infrastructure/database/data-source";
import { MigratingStateStore } from "@/infrastructure/services/storage/migrating-state-store";
import { PostgresStateStore } from "@/infrastructure/services/storage/postgres-state-store";
import { TypeOrmDocumentRepository } from "@/infrastructure/database/repositories/typeorm-document.repository";
import { TypeOrmUserRepository } from "@/infrastructure/database/repositories/typeorm-user.repository";
import { TypeOrmUserCostRepository } from "@/infrastructure/database/repositories/typeorm-user-cost.repository";

import { GoogleOAuthService } from "@/infrastructure/services/auth/google-oauth.service";
import { JwtTokenService } from "@/infrastructure/services/auth/jwt-token.service";
import { CryptoIdGenerator } from "@/infrastructure/services/generators/crypto-id-generator";

import { BrevoContactSync } from "@/infrastructure/services/marketing/brevo-contact-sync";

import { S3FileStorage } from "@/infrastructure/services/storage/s3-file-storage";
import { PdfiumPageRenderer } from "@/infrastructure/services/documents/pdfium-page-renderer";
import { PaddleOcrTextExtractor } from "@/infrastructure/services/documents/paddle-ocr-text-extractor";
import { HfVlTextExtractor } from "@/infrastructure/services/documents/hf-vl-text-extractor";
import { DocLayoutRegionDetector } from "@/infrastructure/services/documents/doclayout-region-detector";
import { RemoteOcrTextExtractor } from "@/infrastructure/services/documents/remote-ocr-text-extractor";

import { StoragePageCache } from "@/infrastructure/services/cache/storage-page-cache";
import { OpenAiTutorService } from "@/infrastructure/services/ai/openai-tutor.service";
import { OpenAiTextToSpeechService } from "@/infrastructure/services/ai/openai-text-to-speech.service";
import { OpenAiSpeechToTextService } from "@/infrastructure/services/ai/openai-speech-to-text.service";
import { ConsoleLogger } from "@/infrastructure/logging/console-logger";

import { CloudTasksExtractionQueue } from "@/infrastructure/services/queue/cloud-tasks-extraction-queue";
import { InProcessExtractionQueue } from "@/infrastructure/services/queue/in-process-extraction-queue";

import { DocumentsController } from "@/infrastructure/http/controllers/documents.controller";
import { ChatController } from "@/infrastructure/http/controllers/chat.controller";
import { TranscriptionController } from "@/infrastructure/http/controllers/transcription.controller";
import { AuthController } from "@/infrastructure/http/controllers/auth.controller";
import { InternalController } from "@/infrastructure/http/controllers/internal.controller";
import { buildRequireAuth } from "@/infrastructure/http/middleware/require-auth";
import { buildRequireWorkerToken } from "@/infrastructure/http/middleware/require-worker-token";
import type { ExtractionQueue } from "@/domain/services/extraction-queue";
import type { ServerDependencies } from "@/infrastructure/http/server";

import { ENV_CONFIG } from "@/config/env.config";
import { MODEL_PRICING } from "@/config/pricing.config";

export interface Container {
  dataSource: DataSource;
  deps: ServerDependencies;
}

export async function buildContainer(): Promise<Container> {
  const logger = new ConsoleLogger(ENV_CONFIG.TUTOR_LOG_VERBOSE);
  const idGenerator = new CryptoIdGenerator();

  // ─── Persistence ─────────────────────────────────────────────────────────
  const dataSource = await initializeDatabase(logger);

  // ─── Domain services (pure business logic) ───────────────────────────────
  const tokenizer = new TokenSimilarity();
  const textNormalizer = new TextNormalizer();
  const quoteLocator = new QuoteLocator(textNormalizer, tokenizer);
  const citationResolver = new CitationResolver(quoteLocator, textNormalizer);
  const referenceFactory = new DocumentReferenceFactory();
  const referenceSelector = new ReferenceSelector(citationResolver, referenceFactory);
  const learnerQuestionExtractor = new LearnerQuestionExtractor();
  const uploadValidator = new UploadValidator();
  const fileNaming = new FileNaming();
  const historySanitizer = new ChatHistorySanitizer();
  const costCalculator = new CostCalculator(MODEL_PRICING, logger);
  const readingOrderBuilder = new ReadingOrderBuilder();

  // ─── Infrastructure adapters (implement domain ports) ────────────────────
  const documentRepository = new TypeOrmDocumentRepository(dataSource);
  const userRepository = new TypeOrmUserRepository(dataSource, idGenerator);
  const userCostRepository = new TypeOrmUserCostRepository(dataSource);
  const oauthProvider = new GoogleOAuthService(ENV_CONFIG);
  const tokenService = new JwtTokenService(ENV_CONFIG);
  const fileStorage = new S3FileStorage(ENV_CONFIG);

  const contactSync = new BrevoContactSync(ENV_CONFIG, logger);

  // const textExtractor = new HfVlTextExtractor(
  //   ENV_CONFIG,
  //   new PdfiumPageRenderer(),
  //   textNormalizer,
  //   logger
  // );

  // const textExtractor = new PaddleOcrTextExtractor(
  //   new PdfiumPageRenderer(),
  //   new DocLayoutRegionDetector(logger),
  //   readingOrderBuilder,
  //   textNormalizer,
  //   new ScriptDirection(),
  //   new RtlVisualOrderConverter(),
  //   new OcrScriptDetector(),
  //   logger
  // );

  const textExtractor = new RemoteOcrTextExtractor(ENV_CONFIG, logger);
  const pdfPageCounter = new PdfiumPageRenderer();

  // Page text and the extraction lease live in Postgres. Old documents still
  // have their pages.json in object storage; it is read once and moved over.
  const stateStore = new MigratingStateStore(new PostgresStateStore(dataSource), fileStorage);
  const documentPagesStore = new DocumentPagesStore(
    stateStore,
    logger,
    ENV_CONFIG.MAX_PAGE_EXTRACTION_ATTEMPTS
  );
  const extractionLease = new ExtractionLease(
    stateStore,
    logger,
    ENV_CONFIG.EXTRACTION_LEASE_TTL_SECONDS
  );

  const useCloudTasks = Boolean(
    ENV_CONFIG.GCP_PROJECT_ID &&
    ENV_CONFIG.GCP_TASKS_LOCATION &&
    ENV_CONFIG.GCP_TASKS_QUEUE &&
    ENV_CONFIG.EXTRACTION_WORKER_URL
  );
  const inProcessQueue = useCloudTasks ? null : new InProcessExtractionQueue(logger);
  const extractionQueue: ExtractionQueue = inProcessQueue ?? new CloudTasksExtractionQueue(ENV_CONFIG, logger);
  logger
    .scope("extraction")
    .info(
      useCloudTasks
        ? `background extraction via Cloud Tasks queue "${ENV_CONFIG.GCP_TASKS_QUEUE}"`
        : "background extraction running in-process — set GCP_TASKS_* to use Cloud Tasks"
    );

  const pageCache = new StoragePageCache(documentPagesStore);
  const tutorService = new OpenAiTutorService(
    ENV_CONFIG,
    referenceSelector,
    learnerQuestionExtractor,
    logger
  );
  const speechService = new OpenAiTextToSpeechService(ENV_CONFIG);
  const transcriptionService = new OpenAiSpeechToTextService(ENV_CONFIG);

  // Single seam every AI flow calls to bill a user's usage (USD + questions).
  const costTracker = new CostTracker(userCostRepository, costCalculator, logger);


  const pdfCompressor = new GhostscriptPdfCompressor(pdfPageCounter, logger, {
    enabled: ENV_CONFIG.PDF_COMPRESSION_ENABLED,
    minBytes: ENV_CONFIG.PDF_COMPRESSION_MIN_BYTES,
    maxBytes: ENV_CONFIG.PDF_COMPRESSION_MAX_BYTES,
    preset: ENV_CONFIG.PDF_COMPRESSION_PRESET,
    minGain: ENV_CONFIG.PDF_COMPRESSION_MIN_GAIN,
    timeoutMs: ENV_CONFIG.PDF_COMPRESSION_TIMEOUT_MS
  });

  // ─── Application use cases ───────────────────────────────────────────────
  const createUploadUrl = new CreateUploadUrlUseCase(
    fileStorage,
    uploadValidator,
    fileNaming,
    idGenerator,
    logger
  );
  const registerUpload = new RegisterUploadUseCase(
    documentRepository,
    fileStorage,
    uploadValidator,
    fileNaming,
    pdfCompressor,
    extractionQueue,
    logger
  );
  const loadLessonPages = new LoadLessonPagesUseCase(
    fileStorage,
    textExtractor,
    pageCache,
    logger,
    ENV_CONFIG.OCR_SOURCE_URL_TTL_SECONDS
  );
  const prepareLessonPages = new PrepareLessonPagesUseCase(
    documentRepository,
    loadLessonPages,
    logger
  );
  const documentFileUrlSigner = new DocumentFileUrlSigner(fileStorage, ENV_CONFIG.DOCUMENT_URL_TTL_SECONDS);
  const getDocument = new GetDocumentUseCase(documentRepository, documentFileUrlSigner);
  const listDocuments = new ListDocumentsUseCase(documentRepository);
  const deleteDocument = new DeleteDocumentUseCase(documentRepository, fileStorage, documentPagesStore);
  const endLessonSession = new EndLessonSessionUseCase(pageCache);
  const pageExtractionDriver = new PageExtractionDriver(
    fileStorage,
    textExtractor,
    documentPagesStore,
    {
      batchSize: ENV_CONFIG.DEFAULT_PAGE_EXTRACTION_BATCH_SIZE,
      concurrency: ENV_CONFIG.PAGE_EXTRACTION_CONCURRENCY,
      sourceUrlTtlSeconds: ENV_CONFIG.OCR_SOURCE_URL_TTL_SECONDS,
      maxPageAttempts: ENV_CONFIG.MAX_PAGE_EXTRACTION_ATTEMPTS,
      breakerFailures: ENV_CONFIG.PAGE_EXTRACTION_BREAKER_FAILURES,
      flushEveryPages: ENV_CONFIG.PAGE_EXTRACTION_FLUSH_PAGES,
      flushEveryMs: ENV_CONFIG.PAGE_EXTRACTION_FLUSH_MS,
      activeReportIntervalMs: ENV_CONFIG.PAGE_EXTRACTION_ACTIVE_REPORT_MS
    }
  );
  const pageExtractionWatcher = new PageExtractionWatcher(
    documentPagesStore,
    extractionLease,
    extractionQueue,
    ENV_CONFIG.MAX_PAGE_EXTRACTION_ATTEMPTS
  );
  const extractDocumentPages = new ExtractDocumentPagesUseCase(
    documentRepository,
    documentPagesStore,
    extractionLease,
    extractionQueue,
    pageExtractionWatcher,
    pageExtractionDriver,
    logger,
    ENV_CONFIG.MAX_PAGE_EXTRACTION_ATTEMPTS
  );
  const runExtractionJob = new RunExtractionJobUseCase(
    documentRepository,
    documentPagesStore,
    extractionLease,
    pageExtractionDriver,
    extractionQueue,
    logger,
    ENV_CONFIG.EXTRACTION_JOB_BUDGET_MS,
    ENV_CONFIG.MAX_PAGE_EXTRACTION_ATTEMPTS,
    Math.max(15_000, Math.floor((ENV_CONFIG.EXTRACTION_LEASE_TTL_SECONDS * 1000) / 3))
  );
  inProcessQueue?.setRunner((job) => runExtractionJob.execute(job));
  const streamChat = new StreamChatUseCase(
    documentRepository,
    tutorService,
    speechService,
    historySanitizer,
    loadLessonPages,
    costTracker,
    logger
  );
  const transcribeAudio = new TranscribeAudioUseCase(
    transcriptionService,
    costTracker,
    logger
  );

  const getGoogleAuthUrl = new GetGoogleAuthUrlUseCase(oauthProvider, idGenerator);
  const authenticateWithGoogle = new AuthenticateWithGoogleUseCase(
    oauthProvider,
    userRepository,
    tokenService,
    contactSync
  );
  const refreshSession = new RefreshSessionUseCase(userRepository, tokenService);
  const getCurrentUser = new GetCurrentUserUseCase(userRepository);

  // The gate every protected route shares, built from the same token service.
  const requireAuth = buildRequireAuth(tokenService);
  const requireWorkerToken = buildRequireWorkerToken(ENV_CONFIG.EXTRACTION_WORKER_TOKEN);

  // ─── HTTP controllers ────────────────────────────────────────────────────
  const deps: ServerDependencies = {
    documents: new DocumentsController(
      createUploadUrl,
      registerUpload,
      getDocument,
      listDocuments,
      deleteDocument,
      endLessonSession,
      prepareLessonPages,
      extractDocumentPages
    ),
    chat: new ChatController(streamChat),
    transcription: new TranscriptionController(transcribeAudio),
    auth: new AuthController(
      getGoogleAuthUrl,
      authenticateWithGoogle,
      refreshSession,
      getCurrentUser,
      logger
    ),
    internal: new InternalController(runExtractionJob),
    requireAuth,
    requireWorkerToken,
    logger
  };

  return { dataSource, deps };
}
