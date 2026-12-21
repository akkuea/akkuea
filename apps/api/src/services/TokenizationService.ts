import { ApiError } from '../errors/ApiError';
import { propertyRepository } from '../repositories/PropertyRepository';
import { userRepository } from '../repositories/UserRepository';
import { getPaymentTokenContractId } from '../config/contracts';
import { pricePerShareToTokenUnits } from '../utils/paymentAmount';
import { logger } from './logger';
import { stellarService } from './StellarService';

export interface TokenizationResponse {
  txHash: string;
  contractId: string;
  sorobanPropertyId: string;
  tokenAddress: string;
  totalShares: number;
  owner: string;
}

interface TokenizationDependencies {
  propertyRepository: typeof propertyRepository;
  userRepository: typeof userRepository;
  stellarService: typeof stellarService;
}

export class TokenizationService {
  constructor(
    private readonly dependencies: TokenizationDependencies = {
      propertyRepository,
      userRepository,
      stellarService,
    },
  ) {}

  async tokenizeProperty(propertyId: string, userAddress?: string): Promise<TokenizationResponse> {
    if (!userAddress) {
      throw new ApiError(401, 'UNAUTHORIZED', 'User address is required for authentication');
    }

    const property = await this.dependencies.propertyRepository.findById(propertyId);
    if (!property) {
      throw ApiError.notFound(`Property with id ${propertyId} not found`);
    }

    if (!property.verified) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Property must be verified before tokenization');
    }

    if (property.tokenAddress || property.tokenizationStatus === 'tokenized') {
      throw ApiError.conflict('Property has already been tokenized');
    }

    const owner = await this.dependencies.userRepository.findById(property.ownerId);
    if (!owner) {
      throw ApiError.internal(`Property owner for ${propertyId} could not be resolved`);
    }

    const { contractId, adminPublicKey, adminSecret } =
      this.dependencies.stellarService.getMintingConfig();

    if (owner.walletAddress !== userAddress && adminPublicKey !== userAddress) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to tokenize this property');
    }

    // Validate payment configuration and price conversion before reserving so
    // a configuration error never leaves a pending reservation behind.
    const paymentToken = getPaymentTokenContractId();
    if (!paymentToken) {
      throw ApiError.badRequest(
        'Payment token is not configured. Set PAYMENT_TOKEN_CONTRACT_ID or the network deployment artifact.',
      );
    }
    this.dependencies.stellarService.assertValidContractId(paymentToken);
    const pricePerShareUnits = pricePerShareToTokenUnits(property.pricePerShare);

    const reservation = await this.dependencies.propertyRepository.reserveTokenization(propertyId);
    if (reservation.outcome === 'not_found') {
      throw ApiError.notFound(`Property with id ${propertyId} not found`);
    }
    if (reservation.outcome === 'already_tokenized') {
      throw ApiError.conflict('Property has already been tokenized');
    }
    if (reservation.outcome === 'in_progress') {
      throw new ApiError(
        409,
        'TOKENIZATION_IN_PROGRESS',
        'Property tokenization is already in progress',
      );
    }

    const { sorobanPropertyId, property: reservedProperty, requiresReconciliation } = reservation;

    logger.info('Property tokenization started', {
      event: 'tokenization_started',
      operation: 'TOKENIZE',
      entity: 'property',
      entityId: propertyId,
      userId: userAddress,
      contractId,
      sorobanPropertyId,
    });

    let txHash = '';
    let reconciled = false;

    try {
      if (requiresReconciliation) {
        const alreadyListed = await this.dependencies.stellarService.isPropertyListedOnChain({
          contractId,
          sorobanPropertyId,
        });
        if (alreadyListed) {
          reconciled = true;
        }
      }

      if (!reconciled) {
        // Tokenization lists the property for sale instead of minting its supply:
        // the contract records the price, the share inventory and the accepted
        // payment token, and every share is minted when a buyer pays for it through
        // `purchase_shares`. No supply exists before the first purchase.
        const result = await this.dependencies.stellarService.listPropertyShares({
          contractId,
          adminPublicKey,
          adminSecret,
          sorobanPropertyId,
          owner: owner.walletAddress,
          pricePerShareUnits,
          sharesForSale: reservedProperty.totalShares,
          paymentToken,
        });
        txHash = result.txHash;
      }
    } catch (error) {
      try {
        await this.dependencies.propertyRepository.markTokenizationFailed(propertyId);
      } catch (markError) {
        logger.error('Failed to record tokenization failure state', markError, {
          event: 'tokenization_failure_state_update_failed',
          operation: 'TOKENIZE',
          entity: 'property',
          entityId: propertyId,
          userId: userAddress,
          contractId,
          sorobanPropertyId,
        });
      }
      logger.error('Property tokenization failed', error, {
        event: 'tokenization_failed',
        operation: 'TOKENIZE',
        entity: 'property',
        entityId: propertyId,
        userId: userAddress,
        contractId,
        sorobanPropertyId,
      });
      throw error;
    }

    const updatedProperty = await this.dependencies.propertyRepository.setTokenizationResult(
      propertyId,
      {
        tokenAddress: contractId,
        sorobanPropertyId,
      },
    );

    if (!updatedProperty) {
      throw ApiError.internal('Tokenization succeeded on-chain, but property update failed');
    }

    if (
      updatedProperty.tokenAddress !== contractId ||
      updatedProperty.sorobanPropertyId !== sorobanPropertyId
    ) {
      logger.error('Property tokenization reconciliation required', {
        event: 'tokenization_reconciliation_required',
        operation: 'TOKENIZE',
        entity: 'property',
        entityId: propertyId,
        userId: userAddress,
        txHash,
        contractId,
        sorobanPropertyId,
      });
      throw ApiError.internal(
        'Tokenization succeeded on-chain, but the property was already updated concurrently',
      );
    }

    logger.info('Property tokenization succeeded', {
      event: 'tokenization_succeeded',
      operation: 'TOKENIZE',
      entity: 'property',
      entityId: propertyId,
      userId: userAddress,
      txHash,
      contractId,
      sorobanPropertyId,
      reconciled,
    });

    return {
      txHash,
      contractId,
      sorobanPropertyId: String(sorobanPropertyId),
      tokenAddress: updatedProperty.tokenAddress!,
      totalShares: updatedProperty.totalShares,
      owner: owner.walletAddress,
    };
  }
}

export const tokenizationService = new TokenizationService();
