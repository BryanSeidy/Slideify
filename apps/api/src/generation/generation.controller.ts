import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  UseGuards,
  Req,
  Res,
} from '@nestjs/common';
/** Minimal structural response surface (avoids a direct express type dependency). */
interface DownloadResponse {
  redirect(url: string): void;
  setHeader(name: string, value: string): void;
  send(body: Buffer): void;
}
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { GenerationService } from './generation.service';
import { countWords } from '@slideify/shared';
import {
  InputTooShortError,
  InputTooLongError,
  GenerationInProgressError,
  NoCreditsError,
} from '../common/errors/http-error';

@ApiTags('generations')
@Controller('generations')
export class GenerationController {
  constructor(private readonly generationService: GenerationService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new generation' })
  @ApiResponse({ status: 201, description: 'Generation created and queued' })
  @ApiResponse({ status: 400, description: 'Invalid input' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 402, description: 'No credits' })
  @ApiResponse({ status: 409, description: 'Generation already in progress' })
  async create(
    @Body() body: { sourceText: string },
    @Req() req: { user: { userId: string } },
  ) {
    const sourceText = typeof body?.sourceText === 'string' ? body.sourceText : '';
    const wordCount = countWords(sourceText);

    if (wordCount < 80) {
      throw new InputTooShortError(
        `Texte trop court — minimum 80 mots. Vous manquez de ${
          80 - wordCount
        } mot(s).`,
      );
    }
    if (wordCount > 3000) {
      throw new InputTooLongError(
        `Texte trop long — maximum 3000 mots. Vous en avez ${
          wordCount - 3000
        } de trop.`,
      );
    }

    // Le service vérifie hasInProgress et hasCredits dans un verrou sérialisé
    const { generationId, status } = await this.generationService.create(
      req.user.userId,
      sourceText,
    );

    return {
      status,
      generationId,
    };
  }

  @Get(':id/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get generation status' })
  @ApiResponse({ status: 200, description: 'Generation status retrieved' })
  @ApiResponse({ status: 404, description: 'Generation not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getStatus(
    @Param('id') id: string,
    @Req() req: { user: { userId: string } },
  ) {
    return this.generationService.getStatus(id, req.user.userId);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get user generations history' })
  @ApiResponse({ status: 200, description: 'User generations history' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async history(@Req() req: { user: { userId: string } }) {
    return this.generationService.history(req.user.userId);
  }

  @Get(':id/outputs')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List downloadable outputs of a generation' })
  @ApiResponse({ status: 200, description: 'Outputs listed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Generation not found' })
  async listOutputs(
    @Param('id') id: string,
    @Req() req: { user: { userId: string } },
  ) {
    return this.generationService.listOutputs(id, req.user.userId);
  }

  @Get(':id/outputs/:outputId/download')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Download an output file (ownership checked)' })
  @ApiResponse({ status: 200, description: 'File streamed' })
  @ApiResponse({ status: 302, description: 'Redirect to a freshly signed URL' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Generation or file not found' })
  @ApiResponse({ status: 410, description: 'File expired' })
  async downloadOutput(
    @Param('id') id: string,
    @Param('outputId') outputId: string,
    @Req() req: { user: { userId: string } },
    @Res() res: DownloadResponse,
  ) {
    const result = await this.generationService.getOutputForDownload(
      id,
      outputId,
      req.user.userId,
    );
    if (result.kind === 'redirect') {
      res.redirect(result.url);
      return;
    }
    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.fileName}"`,
    );
    res.setHeader('Content-Length', String(result.buffer.length));
    res.send(result.buffer);
  }
}
