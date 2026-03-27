import { spawn, ChildProcessWithoutNullStreams, ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { URI } from 'vscode-uri'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { DasSettings } from '../dasSettings'
import { ValidationResult } from '../completion'

/**
 * Encapsulates compiler subprocess management and execution.
 * Handles temp file lifecycle, argument building, process spawning, and result parsing.
 */
export class CompilerService {
  private validateId = 0

  /**
   * Run validation on a document and return the compiler result.
   */
  async runValidation(
    doc: TextDocument,
    settings: DasSettings,
    workspaceFolders: string[],
    isGlobalCompletion: boolean = false,
    autoFormat: boolean = false,
    onProcess?: (child: ChildProcess) => void
  ): Promise<{result: ValidationResult; autoFormatResult?: string}> {
    const fileUri = doc.uri
    const fileVersion = doc.version
    const filePath = URI.parse(fileUri).fsPath

    // Generate unique temp file names
    const tempFilePrefix = `${this.hashCode(fileUri).toString(16)}_${this.validateId.toString(16)}_${fileVersion.toString(16)}`
    const tempFileName = `${tempFilePrefix}_${path.basename(filePath)}`
    const resultFileName = `${tempFileName}_res`
    this.validateId++

    const tempFilePath = path.join(os.tmpdir(), tempFileName)
    const resultFilePath = path.join(os.tmpdir(), resultFileName)

    const cleanup = () => {
      try { fs.rmSync(tempFilePath, { force: true }) } catch (e) { /* empty */ }
      try { fs.rmSync(resultFilePath, { force: true }) } catch (e) { /* empty */ }
    }

    try {
      // Write document content to temp file
      fs.writeFileSync(tempFilePath, doc.getText())
      fs.writeFileSync(resultFilePath, '')

      // Build compiler arguments
      const args = this.buildCompilerArgs(
        settings,
        workspaceFolders[0],
        tempFilePath,
        filePath,
        resultFilePath,
        isGlobalCompletion,
        autoFormat
      )

      // Determine compiler binary path
      let compiler = settings.compiler || 'daScript'
      if (workspaceFolders.length > 0) {
        compiler = compiler.replace('${workspaceFolder}', workspaceFolders[0])
      }

      // Spawn compiler process
      // validate_file.das lives next to out/ in our server/
      const scriptPath = process.argv[1]
      const serverDir = path.dirname(path.dirname(scriptPath))
      const validateScript = path.join(serverDir, 'validate_file.das')

      // cwd = compiler's own directory so daScript finds daslib/ next to the executable.
      // validate_file.das is absolute so 'require completion_boost' resolves relative to it (serverDir).
      const compilerDir = path.isAbsolute(compiler) ? path.dirname(compiler) : serverDir
      const absoluteArgs = args.map(a => a === 'validate_file.das' ? validateScript : a)

      console.log(`> validating ${fileUri} version ${fileVersion}`)
      console.log(`> compiler: ${compiler}`)
      console.log(`> args: ${absoluteArgs.join(' ')}`)

      const child = spawn(compiler, absoluteArgs, { cwd: compilerDir })
      console.log(`[PROCESS] New process spawned for ${fileUri}: pid=${child.pid}`)
      if (onProcess) onProcess(child)

      // Collect output and errors
      const result = await this.waitForProcessCompletion(
        child,
        resultFilePath,
        autoFormat,
        fileUri,
        fileVersion
      )

      if (autoFormat) {
        return { result: { errors: [] } as ValidationResult, autoFormatResult: result }
      }

      const parsed = JSON.parse(result) as ValidationResult

      // Normalize error.file to the canonical filePath:
      // - The compiler may report errors with tempFilePath (errors inside function bodies).
      // - On Windows, drive letters may differ in case (c:\ vs C:\) from the URI the
      //   client uses. Remap any error.file that resolves to the same file as filePath or
      //   tempFilePath so AtToUri produces the correct document URI.
      const lowerFilePath = filePath.toLowerCase()
      const lowerTempPath = tempFilePath.toLowerCase()
      for (const error of parsed.errors) {
        if (!error.file) continue
        const lowerErrorFile = error.file.toLowerCase()
        if (lowerErrorFile === lowerTempPath || lowerErrorFile === lowerFilePath) {
          error.file = filePath
        }
      }

      return { result: parsed }
    } finally {
      cleanup()
    }
  }

  private buildCompilerArgs(
    settings: DasSettings,
    workspaceFolder: string,
    tempFilePath: string,
    filePath: string,
    resultFilePath: string,
    isGlobalCompletion: boolean,
    autoFormat: boolean
  ): string[] {
    const args = settings.server.args.map(
      p => p.replace('${file}', 'validate_file.das').replace('${workspaceFolder}', workspaceFolder)
    )

    if (args.indexOf('--') < 0) {
      args.push('--')
    }

    args.push('--file', tempFilePath)
    args.push('--original-file', filePath)
    args.push('--result', resultFilePath)

    // Project file
    if (settings.project?.file) {
      const projectFile = settings.project.file.replace('${workspaceFolder}', workspaceFolder)
      args.push('--project-file', projectFile)
    }

    // Compiler policies
    if (settings.policies?.no_global_variables) args.push('--no-global-variables')
    if (settings.policies?.no_unused_block_arguments) args.push('--no-unused-block-arguments')
    if (settings.policies?.no_unused_function_arguments) args.push('--no-unused-function-arguments')
    if (settings.policies?.fail_on_lack_of_aot_export) args.push('--fail-on-lack-of-aot-export')
    if (settings.policies?.gen2_make_syntax) args.push('--gen2-make-syntax')
    if (settings.policies?.version_2_syntax) args.push('--version-2-syntax')
    if (settings.policies?.strict_properties) args.push('--strict-properties')

    if ((settings.policies?.always_report_candidates_threshold ?? 6) !== 6) {
      args.push('--always-report-candidates-threshold', settings.policies.always_report_candidates_threshold.toString())
    }
    if ((settings.policies?.max_infer_passes ?? 50) !== 50) {
      args.push('--max-infer-passes', settings.policies.max_infer_passes.toString())
    }

    // Global completion flag
    if (isGlobalCompletion) {
      args.push('--global-completion')
    }

    // File access roots
    if (settings.project?.fileAccessRoots) {
      for (const rootName in settings.project.fileAccessRoots) {
        const fixedRoot = settings.project.fileAccessRoots[rootName].replace('${workspaceFolder}', workspaceFolder)
        args.push('--file-access-root', `${rootName}:${fixedRoot}`)
      }
    }

    // Auto-format flag
    if (autoFormat) {
      args.push('--auto-format')
    }

    return args
  }

  private async waitForProcessCompletion(
    child: ChildProcessWithoutNullStreams,
    resultFilePath: string,
    autoFormat: boolean,
    fileUri: string,
    fileVersion: number
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let output = ''
      let stderrOutput = ''

      child.stdout.on('data', (data: any) => {
        output += data
      })

      child.stderr.on('data', (data: any) => {
        stderrOutput += data
      })

      child.on('error', (error: any) => {
        console.error(`[PROCESS] Validation process error for ${fileUri}: pid=${child.pid}, error=${error}`)
        reject(error)
      })

      child.on('close', (exitCode: any) => {
        if (exitCode === null) {
          console.log(`[PROCESS] Validation process for ${fileUri} was killed (exitCode: null), pid=${child.pid}`)
          reject(new Error('Process was killed'))
          return
        }

        console.log(`[PROCESS] Validation process for ${fileUri} exited: exitCode=${exitCode}, pid=${child.pid}`)
        if (stderrOutput.trim()) console.error(`[STDERR]\n${stderrOutput.trim()}`)
        if (output.trim()) console.log(`[STDOUT]\n${output.trim()}`)

        let result = ''
        try {
          result = fs.readFileSync(resultFilePath, 'utf8')
        } catch (error) {
          console.error(`Failed to read result file ${resultFilePath}:`, error)
          reject(error)
          return
        }

        if (!result || result.trim().length === 0) {
          // Compiler failed before writing results (e.g. validate_file.das not found, or crash)
          // Return empty ValidationResult so callers get no diagnostics rather than a crash
          console.warn(`[PROCESS] Result file is empty for ${fileUri} (exitCode=${exitCode}) — returning empty result`)
          resolve(JSON.stringify({ errors: [], tokens: [], completion: { functions: [], structs: [], enums: [], typeDefs: [], typeDecls: [], globals: [] }, dasRoot: '', requirements: [], builtinMods: [] }))
          return
        }

        resolve(result)
      })
    })
  }

  private hashCode(str: string): number {
    let hash = 0
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i)
      hash = (hash << 5) - hash + char
      hash |= 0 // Convert to 32bit integer
    }
    return Math.abs(hash)
  }
}
