import { d, type Schema } from "desy";

export type GeminiVersion = "v1" | "v1beta";
type Check = (value: unknown, version: GeminiVersion) => boolean;
type Fields = Record<string, Check>;

function checkRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): boolean { return typeof value === "string"; }
function boolean(value: unknown): boolean { return typeof value === "boolean"; }
function number(value: unknown): boolean { return typeof value === "number" && Number.isFinite(value); }
function int32(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}
function int64(value: unknown): boolean {
  return (typeof value === "string" && /^-?\d+$/.test(value)) || Number.isInteger(value);
}
// JSON.parse has already validated arbitrary JSON inside function arguments and JSON Schema.
function jsonValue(): boolean { return true; }
function enumeration(...values: string[]): Check {
  return (value) => (typeof value === "string" && values.includes(value)) || int32(value);
}
function array(check: Check): Check {
  return (value, version) => Array.isArray(value) && value.every((item) => check(item, version));
}
function dictionary(check: Check): Check {
  return (value, version) => checkRecord(value) && Object.values(value).every((item) => check(item, version));
}
function betaOnly(check: Check): Check {
  return (value, version) => version === "v1beta" && check(value, version);
}
function message(name: string): Check {
  return (value, version) => {
    if (!checkRecord(value)) {
      return false;
    }
    const fields = messages[name]!;
    const seen = new Set<string>();
    for (const [key, item] of Object.entries(value)) {
      const field = Object.hasOwn(fields, key) ? key : key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
      if (!Object.hasOwn(fields, field) || seen.has(field) || !fields[field]!(item, version)) {
        return false;
      }
      seen.add(field);
    }
    return true;
  };
}

// Request-reachable fields from Google's public v1 and v1beta discovery documents, revision 20261204.
// Resource names, model-specific capabilities and cross-field constraints are checked by Google.
const messages: Record<string, Fields> = {
  AudioMetadata: {
    endOffset: text,
    startOffset: text,
  },
  AudioResponseFormat: {
    bitRate: int32,
    delivery: enumeration("DELIVERY_UNSPECIFIED", "INLINE", "URI"),
    mimeType: enumeration("MIME_TYPE_UNSPECIFIED", "AUDIO_MP3", "AUDIO_OGG_OPUS", "AUDIO_L16", "AUDIO_WAV", "AUDIO_ALAW", "AUDIO_MULAW"),
    sampleRate: int32,
  },
  AudioTranscription: {
    speakerLabel: text,
    text: text,
    words: array(message("WordInfo")),
  },
  AudioTranscriptionConfig: {
    adaptationPhrases: array(text),
    customVocabulary: array(text),
    diarization: boolean,
    languageAuto: message("LanguageAuto"),
    languageCodes: array(text),
    languageHints: message("LanguageHints"),
    mode: enumeration("MODE_UNSPECIFIED", "VERBATIM", "SMART"),
    sourceText: text,
    wordTimestamp: boolean,
  },
  Blob: {
    data: text,
    displayName: betaOnly(text),
    mimeType: text,
  },
  CodeExecution: {

  },
  CodeExecutionResult: {
    id: text,
    outcome: enumeration("OUTCOME_UNSPECIFIED", "OUTCOME_OK", "OUTCOME_FAILED", "OUTCOME_DEADLINE_EXCEEDED"),
    output: text,
  },
  ComputerUse: {
    disabledSafetyPolicies: array(enumeration("SAFETY_POLICY_UNSPECIFIED", "FINANCIAL_TRANSACTIONS", "SENSITIVE_DATA_MODIFICATION", "COMMUNICATION_TOOL", "ACCOUNT_CREATION", "DATA_MODIFICATION", "USER_CONSENT_MANAGEMENT", "LEGAL_TERMS_AND_AGREEMENTS")),
    enablePromptInjectionDetection: boolean,
    environment: enumeration("ENVIRONMENT_UNSPECIFIED", "ENVIRONMENT_BROWSER", "ENVIRONMENT_MOBILE", "ENVIRONMENT_DESKTOP"),
    excludedPredefinedFunctions: array(text),
  },
  Content: {
    parts: array(message("Part")),
    role: text,
  },
  DocumentMetadata: {
    contentLayers: array(enumeration("CONTENT_LAYER_UNSPECIFIED", "PAGE_IMAGE", "PAGE_TEXT")),
    endPage: int32,
    startPage: int32,
  },
  DynamicRetrievalConfig: {
    dynamicThreshold: number,
    mode: enumeration("MODE_UNSPECIFIED", "MODE_DYNAMIC"),
  },
  ExecutableCode: {
    code: text,
    id: text,
    language: enumeration("LANGUAGE_UNSPECIFIED", "PYTHON"),
  },
  FileData: {
    displayName: betaOnly(text),
    fileUri: text,
    mimeType: text,
  },
  FileSearch: {
    fileSearchStoreNames: array(text),
    metadataFilter: text,
    topK: int32,
  },
  FunctionCall: {
    args: dictionary(jsonValue),
    id: text,
    name: text,
  },
  FunctionCallingConfig: {
    allowedFunctionNames: array(text),
    mode: enumeration("MODE_UNSPECIFIED", "AUTO", "ANY", "NONE", "VALIDATED"),
  },
  FunctionDeclaration: {
    behavior: betaOnly(enumeration("UNSPECIFIED", "BLOCKING", "NON_BLOCKING")),
    description: text,
    name: text,
    parameters: message("Schema"),
    parametersJsonSchema: jsonValue,
    response: message("Schema"),
    responseJsonSchema: jsonValue,
  },
  FunctionResponse: {
    id: text,
    name: text,
    parts: array(message("FunctionResponsePart")),
    response: dictionary(jsonValue),
    scheduling: betaOnly(enumeration("SCHEDULING_UNSPECIFIED", "SILENT", "WHEN_IDLE", "INTERRUPT")),
    willContinue: betaOnly(boolean),
  },
  FunctionResponseBlob: {
    data: text,
    displayName: text,
    mimeType: text,
  },
  FunctionResponseFileData: {
    displayName: text,
    fileUri: text,
    mimeType: text,
  },
  FunctionResponsePart: {
    audioMetadata: message("AudioMetadata"),
    documentMetadata: message("DocumentMetadata"),
    fileData: message("FunctionResponseFileData"),
    inlineData: message("FunctionResponseBlob"),
    mediaProcessing: enumeration("MEDIA_PROCESSING_UNSPECIFIED", "STATIC", "AGENTIC"),
    mediaResolution: message("MediaResolution"),
    spreadsheetMetadata: message("SpreadsheetMetadata"),
    videoMetadata: message("VideoMetadata"),
  },
  GenerateContentRequest: {
    cachedContent: betaOnly(text),
    contents: array(message("Content")),
    continuationToken: text,
    generationConfig: message("GenerationConfig"),
    labels: betaOnly(dictionary(text)),
    model: text,
    safetySettings: array(message("SafetySetting")),
    serviceTier: enumeration("unspecified", "standard", "flex", "priority"),
    store: boolean,
    systemInstruction: message("Content"),
    toolConfig: message("ToolConfig"),
    tools: array(message("Tool")),
  },
  GenerationConfig: {
    _responseJsonSchema: jsonValue,
    audioTranscriptionConfig: betaOnly(message("AudioTranscriptionConfig")),
    candidateCount: int32,
    enableAffectiveDialog: betaOnly(boolean),
    enableEnhancedCivicAnswers: boolean,
    frequencyPenalty: number,
    imageConfig: message("ImageConfig"),
    logprobs: int32,
    maxOutputTokens: int32,
    mediaResolution: enumeration("MEDIA_RESOLUTION_UNSPECIFIED", "MEDIA_RESOLUTION_LOW", "MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH"),
    presencePenalty: number,
    responseFormat: message("ResponseFormatConfig"),
    responseJsonSchema: jsonValue,
    responseLogprobs: boolean,
    responseMimeType: text,
    responseModalities: array(enumeration("MODALITY_UNSPECIFIED", "TEXT", "IMAGE", "AUDIO")),
    responseSchema: message("Schema"),
    seed: int32,
    speechConfig: betaOnly(message("SpeechConfig")),
    stopSequences: array(text),
    temperature: number,
    thinkingConfig: message("ThinkingConfig"),
    topK: int32,
    topP: number,
    translationConfig: betaOnly(message("TranslationConfig")),
  },
  GoogleMaps: {
    enableWidget: boolean,
  },
  GoogleSearch: {
    searchTypes: message("SearchTypes"),
    timeRangeFilter: message("Interval"),
  },
  GoogleSearchRetrieval: {
    dynamicRetrievalConfig: message("DynamicRetrievalConfig"),
  },
  ImageConfig: {
    aspectRatio: text,
    imageSize: text,
  },
  ImageResponseFormat: {
    aspectRatio: enumeration("ASPECT_RATIO_UNSPECIFIED", "ASPECT_RATIO_ONE_BY_ONE", "ASPECT_RATIO_TWO_BY_THREE", "ASPECT_RATIO_THREE_BY_TWO", "ASPECT_RATIO_THREE_BY_FOUR", "ASPECT_RATIO_FOUR_BY_THREE", "ASPECT_RATIO_FOUR_BY_FIVE", "ASPECT_RATIO_FIVE_BY_FOUR", "ASPECT_RATIO_NINE_BY_SIXTEEN", "ASPECT_RATIO_SIXTEEN_BY_NINE", "ASPECT_RATIO_TWENTY_ONE_BY_NINE", "ASPECT_RATIO_ONE_BY_EIGHT", "ASPECT_RATIO_EIGHT_BY_ONE", "ASPECT_RATIO_ONE_BY_FOUR", "ASPECT_RATIO_FOUR_BY_ONE"),
    delivery: enumeration("DELIVERY_UNSPECIFIED", "INLINE", "URI"),
    imageSize: enumeration("IMAGE_SIZE_UNSPECIFIED", "IMAGE_SIZE_FIVE_TWELVE", "IMAGE_SIZE_ONE_K", "IMAGE_SIZE_TWO_K", "IMAGE_SIZE_FOUR_K"),
    mimeType: enumeration("MIME_TYPE_UNSPECIFIED", "IMAGE_JPEG"),
  },
  ImageSearch: {

  },
  Interval: {
    endTime: text,
    startTime: text,
  },
  LanguageAuto: {

  },
  LanguageHints: {
    languageCodes: array(text),
  },
  LatLng: {
    latitude: number,
    longitude: number,
  },
  McpServer: {
    name: text,
    streamableHttpTransport: message("StreamableHttpTransport"),
  },
  MultiSpeakerVoiceConfig: {
    speakerVoiceConfigs: array(message("SpeakerVoiceConfig")),
  },
  Part: {
    audioMetadata: message("AudioMetadata"),
    audioTranscription: betaOnly(message("AudioTranscription")),
    codeExecutionResult: message("CodeExecutionResult"),
    documentMetadata: message("DocumentMetadata"),
    executableCode: message("ExecutableCode"),
    fileData: message("FileData"),
    functionCall: message("FunctionCall"),
    functionResponse: message("FunctionResponse"),
    inlineData: message("Blob"),
    mediaProcessing: enumeration("MEDIA_PROCESSING_UNSPECIFIED", "STATIC", "AGENTIC"),
    mediaResolution: message("MediaResolution"),
    partMetadata: dictionary(jsonValue),
    speechMetadata: betaOnly(message("SpeechMetadata")),
    spreadsheetMetadata: message("SpreadsheetMetadata"),
    text: text,
    thought: boolean,
    thoughtSignature: text,
    toolCall: message("ToolCall"),
    toolResponse: message("ToolResponse"),
    videoMetadata: message("VideoMetadata"),
  },
  PrebuiltVoiceConfig: {
    voiceName: text,
  },
  ResponseFormatConfig: {
    audio: message("AudioResponseFormat"),
    image: message("ImageResponseFormat"),
    text: message("TextResponseFormat"),
  },
  RetrievalConfig: {
    languageCode: text,
    latLng: message("LatLng"),
  },
  SafetySetting: {
    category: enumeration("HARM_CATEGORY_UNSPECIFIED", "HARM_CATEGORY_DEROGATORY", "HARM_CATEGORY_TOXICITY", "HARM_CATEGORY_VIOLENCE", "HARM_CATEGORY_SEXUAL", "HARM_CATEGORY_MEDICAL", "HARM_CATEGORY_DANGEROUS", "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH", "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT", "HARM_CATEGORY_CIVIC_INTEGRITY", "HARM_CATEGORY_JAILBREAK"),
    threshold: enumeration("HARM_BLOCK_THRESHOLD_UNSPECIFIED", "BLOCK_LOW_AND_ABOVE", "BLOCK_MEDIUM_AND_ABOVE", "BLOCK_ONLY_HIGH", "BLOCK_NONE", "OFF"),
  },
  Schema: {
    anyOf: array(message("Schema")),
    default: jsonValue,
    description: text,
    enum: array(text),
    example: jsonValue,
    format: text,
    items: message("Schema"),
    maxItems: int64,
    maxLength: int64,
    maxProperties: int64,
    maximum: number,
    minItems: int64,
    minLength: int64,
    minProperties: int64,
    minimum: number,
    nullable: boolean,
    pattern: text,
    properties: dictionary(message("Schema")),
    propertyOrdering: array(text),
    required: array(text),
    title: text,
    type: enumeration("TYPE_UNSPECIFIED", "STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"),
  },
  SearchTypes: {
    imageSearch: message("ImageSearch"),
    webSearch: message("WebSearch"),
  },
  SpeakerVoiceConfig: {
    speaker: text,
    voiceConfig: message("VoiceConfig"),
  },
  SpeechConfig: {
    languageCode: text,
    multiSpeakerVoiceConfig: message("MultiSpeakerVoiceConfig"),
    textNormalization: enumeration("TEXT_NORMALIZATION_UNSPECIFIED", "AUTO", "ENABLED", "DISABLED"),
    voiceConfig: message("VoiceConfig"),
  },
  SpeechMetadata: {
    speaker: text,
    style: text,
  },
  SpreadsheetMetadata: {
    contentLayers: array(enumeration("CONTENT_LAYER_UNSPECIFIED", "DATA", "FORMULAS", "VISUAL")),
    sheetIndex: int32,
    visibleCells: text,
  },
  StreamableHttpTransport: {
    headers: dictionary(text),
    sseReadTimeout: text,
    terminateOnClose: boolean,
    timeout: text,
    url: text,
  },
  TextResponseFormat: {
    mimeType: enumeration("MIME_TYPE_UNSPECIFIED", "APPLICATION_JSON", "TEXT_PLAIN"),
    schema: jsonValue,
  },
  ThinkingConfig: {
    includeThoughts: boolean,
    thinkingBudget: int32,
    thinkingLevel: enumeration("THINKING_LEVEL_UNSPECIFIED", "MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"),
  },
  Tool: {
    codeExecution: message("CodeExecution"),
    computerUse: message("ComputerUse"),
    fileSearch: message("FileSearch"),
    functionDeclarations: array(message("FunctionDeclaration")),
    googleMaps: message("GoogleMaps"),
    googleSearch: message("GoogleSearch"),
    googleSearchRetrieval: message("GoogleSearchRetrieval"),
    mcpServers: array(message("McpServer")),
    urlContext: message("UrlContext"),
  },
  ToolCall: {
    args: dictionary(jsonValue),
    id: text,
    toolName: text,
    toolType: enumeration("TOOL_TYPE_UNSPECIFIED", "GOOGLE_SEARCH_WEB", "GOOGLE_SEARCH_IMAGE", "URL_CONTEXT", "GOOGLE_MAPS", "FILE_SEARCH", "MEDIA_PROCESSING"),
  },
  ToolConfig: {
    functionCallingConfig: message("FunctionCallingConfig"),
    includeServerSideToolInvocations: boolean,
    retrievalConfig: message("RetrievalConfig"),
  },
  ToolResponse: {
    id: text,
    response: dictionary(jsonValue),
    toolType: enumeration("TOOL_TYPE_UNSPECIFIED", "GOOGLE_SEARCH_WEB", "GOOGLE_SEARCH_IMAGE", "URL_CONTEXT", "GOOGLE_MAPS", "FILE_SEARCH", "MEDIA_PROCESSING"),
  },
  TranslationConfig: {
    echoTargetLanguage: boolean,
    targetLanguageCode: text,
  },
  UrlContext: {

  },
  MediaResolution: {
    level: enumeration("MEDIA_RESOLUTION_UNSPECIFIED", "MEDIA_RESOLUTION_LOW", "MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH", "MEDIA_RESOLUTION_ULTRA_HIGH"),
  },
  VideoMetadata: {
    contentLayers: array(enumeration("CONTENT_LAYER_UNSPECIFIED", "FRAMES", "AUDIO", "TRANSCRIPT")),
    endOffset: text,
    fps: number,
    startOffset: text,
  },
  VoiceConfig: {
    prebuiltVoiceConfig: message("PrebuiltVoiceConfig"),
    voice: text,
  },
  WebSearch: {

  },
  WordInfo: {
    endOffset: text,
    startOffset: text,
    word: text,
  },
};

const checkFields = message("GenerateContentRequest");
function createRequestSchema(version: GeminiVersion): Schema<unknown> {
  return d.mixed().test((value) => (
    checkRecord(value) && Array.isArray(value.contents) && value.contents.length > 0 && checkFields(value, version)
      ? "" : "Invalid GenerateContentRequest"
  ));
}

const requests = { v1: createRequestSchema("v1"), v1beta: createRequestSchema("v1beta") };

export function checkGeminiRequest(value: unknown, version: GeminiVersion): value is Record<string, unknown> {
  return requests[version].validate(value) === "";
}
