import { Controller, Get, Res, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { HealthService } from './health.service';

@Controller()
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * GET /health - Zero database liveness probe.
   * Returns immediately without acquiring database connections.
   */
  @Get('health')
  checkHealth(@Res() res: Response) {
    const result = this.healthService.checkLiveness();
    const status = result.ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
    return res.status(status).json(result);
  }

  /**
   * GET /ready - Database readiness probe with 15-second query caching.
   */
  @Get(['ready', 'health/ready'])
  async checkReady(@Res() res: Response) {
    const result = await this.healthService.checkReadiness();
    const status = result.ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
    return res.status(status).json(result);
  }
}

