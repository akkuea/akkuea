#![no_std]

//! Game marketplace contract.
//!
//! # Events
//!
//! Each state-changing call emits one contract event. Topics are listed in
//! order; the event data is either the single price value or void.
//!
//! - `PropertyListed`
//!   - topics: `PropertyListed`, `property_id: u32`, `seller: Address`
//!   - data: `price: i128`
//! - `PropertyBought`
//!   - topics: `PropertyBought`, `property_id: u32`, `buyer: Address`, `seller: Address`
//!   - data: `price: i128`
//! - `PropertyListingCancelled`
//!   - topics: `PropertyListingCancelled`, `property_id: u32`, `seller: Address`
//!   - data: void

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, panic_with_error, token, Address, Env, Vec,
};

// ── Errors ────────────────────────────────────────────────────────────────────

#[soroban_sdk::contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MarketError {
    NotInitialized = 1,
    AlreadyListed = 3,
    NotListed = 4,
    NotSeller = 5,
    InsufficientBalance = 6,
    Reentrancy = 7,
    InvalidPrice = 8,
}

// ── Storage types ─────────────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Listing {
    pub seller: Address,
    pub property_id: u32,
    pub price: i128,
}

/// A listing together with the index slot it occupies, so removing a listing
/// can move the last slot into the freed one (swap-remove) in constant time
/// instead of scanning the whole index.
///
/// Internal only: `get_listing` / `get_all_listings` keep returning `Listing`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct StoredListing {
    listing: Listing,
    slot: u32,
}

#[contracttype]
enum DataKey {
    NftContract,
    LandToken,
    /// Number of active index slots. Small, scalar, kept in instance storage.
    ListingCount,
    /// Persistent: the `StoredListing` for a property id.
    Listing(u32),
    /// Persistent: the property id occupying index slot `u32`.
    IndexSlot(u32),
    Guard,
}

// ── Events ────────────────────────────────────────────────────────────────────

/// Emitted when a property is listed for sale.
///
/// Topics: `(PropertyListed, property_id, seller)`. Data: `price`.
#[contractevent(topics = ["PropertyListed"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PropertyListed {
    #[topic]
    pub property_id: u32,
    #[topic]
    pub seller: Address,
    pub price: i128,
}

/// Emitted when a listed property is bought.
///
/// Topics: `(PropertyBought, property_id, buyer, seller)`. Data: `price`.
#[contractevent(topics = ["PropertyBought"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PropertyBought {
    #[topic]
    pub property_id: u32,
    #[topic]
    pub buyer: Address,
    #[topic]
    pub seller: Address,
    pub price: i128,
}

/// Emitted when a seller cancels a listing.
///
/// Topics: `(PropertyListingCancelled, property_id, seller)`. Data: void.
#[contractevent(topics = ["PropertyListingCancelled"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PropertyListingCancelled {
    #[topic]
    pub property_id: u32,
    #[topic]
    pub seller: Address,
}

// ── TTL ───────────────────────────────────────────────────────────────────────
//
// Same TTL the other game contracts use (see the `bump_persistent` helper in
// `game-property-nft`). Applied to every listing/index write and to the
// instance on each state-changing call.

const STORAGE_TTL: u32 = 518_400;

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, STORAGE_TTL, STORAGE_TTL);
}

// ── Re-entrancy guard ─────────────────────────────────────────────────────────

struct ExecutionGuard<'a> {
    env: &'a Env,
}

impl<'a> ExecutionGuard<'a> {
    fn acquire(env: &'a Env) -> Result<Self, MarketError> {
        let locked: bool = env
            .storage()
            .instance()
            .get(&DataKey::Guard)
            .unwrap_or(false);
        if locked {
            return Err(MarketError::Reentrancy);
        }
        env.storage().instance().set(&DataKey::Guard, &true);
        Ok(Self { env })
    }
}

impl Drop for ExecutionGuard<'_> {
    fn drop(&mut self) {
        self.env.storage().instance().set(&DataKey::Guard, &false);
    }
}

// ── Minimal NFT client interface ──────────────────────────────────────────────
//
// We only need `transfer` and `transfer_from` from the PropertyNFT contract.
// Declaring a minimal client avoids importing the full crate in production code.

mod nft_interface {
    use soroban_sdk::{contractclient, Address, Env};

    #[contractclient(name = "NftContractClient")]
    #[allow(dead_code)]
    pub trait NftInterface {
        fn transfer(env: Env, from: Address, to: Address, property_id: u32);
        fn transfer_from(env: Env, spender: Address, from: Address, to: Address, property_id: u32);
    }
}

use nft_interface::NftContractClient;

// ── Contract ──────────────────────────────────────────────────────────────────

#[contract]
pub struct GameMarketplace;

#[contractimpl]
impl GameMarketplace {
    /// Atomically store the NFT and LAND token contract addresses at deployment.
    pub fn __constructor(env: Env, nft_contract: Address, land_token: Address) {
        env.storage()
            .instance()
            .set(&DataKey::NftContract, &nft_contract);
        env.storage()
            .instance()
            .set(&DataKey::LandToken, &land_token);
        env.storage().instance().set(&DataKey::ListingCount, &0_u32);
        Self::extend_instance_ttl(&env);
    }

    /// List a property for sale.
    ///
    /// The seller must have already called `approve(seller, marketplace, property_id)`
    /// on the NFT contract. This function calls `transfer_from` to take custody.
    /// `price` must be strictly positive.
    ///
    /// Rent uses the reset-on-transfer policy implemented in `game-property-nft`.
    /// Escrow is an ownership change, so listing moves the tile's
    /// `last_claimed_ledger` to the current ledger: the seller forfeits any
    /// unclaimed rent and must call `claim_rental` before listing, and time
    /// spent in escrow never accrues rent for the seller or the buyer. `buy`
    /// checkpoints again when it hands the tile to the buyer, so the buyer's
    /// accrual starts at the purchase ledger and never includes the seller's
    /// backlog. The improvement `level` is preserved through `list`, `buy`
    /// and `cancel`.
    pub fn list(env: Env, seller: Address, property_id: u32, price: i128) {
        seller.require_auth();

        if price <= 0 {
            panic_with_error!(&env, MarketError::InvalidPrice);
        }

        if env
            .storage()
            .persistent()
            .has(&DataKey::Listing(property_id))
        {
            panic_with_error!(&env, MarketError::AlreadyListed);
        }

        let nft: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotInitialized));

        // Take custody: transfer NFT from seller to this contract.
        let marketplace = env.current_contract_address();
        let nft_client = NftContractClient::new(&env, &nft);
        nft_client.transfer_from(&marketplace, &seller, &marketplace, &property_id);

        // Append to the index: the new listing takes the next free slot.
        let slot = Self::listing_count(&env);
        let seller_for_event = seller.clone();
        let stored = StoredListing {
            listing: Listing {
                seller,
                property_id,
                price,
            },
            slot,
        };

        let listing_key = DataKey::Listing(property_id);
        env.storage().persistent().set(&listing_key, &stored);
        bump_persistent(&env, &listing_key);

        let index_key = DataKey::IndexSlot(slot);
        env.storage().persistent().set(&index_key, &property_id);
        bump_persistent(&env, &index_key);

        env.storage()
            .instance()
            .set(&DataKey::ListingCount, &(slot + 1));
        Self::extend_instance_ttl(&env);

        // Emit PropertyListed event after successful state change.
        PropertyListed {
            property_id,
            seller: seller_for_event,
            price,
        }
        .publish(&env);
    }

    /// Purchase a listed property.
    ///
    /// Atomically transfers LAND tokens from buyer to seller and the NFT from
    /// escrow to buyer. Uses an ExecutionGuard to prevent re-entrancy.
    pub fn buy(env: Env, buyer: Address, property_id: u32) {
        buyer.require_auth();

        let _guard = ExecutionGuard::acquire(&env).unwrap_or_else(|e| panic_with_error!(&env, e));

        let stored: StoredListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(property_id))
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotListed));
        let listing = stored.listing.clone();

        let land: Address = env
            .storage()
            .instance()
            .get(&DataKey::LandToken)
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotInitialized));

        let nft: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotInitialized));

        // Check buyer balance before any state change.
        let land_client = token::Client::new(&env, &land);
        let balance = land_client.balance(&buyer);
        if balance < listing.price {
            panic_with_error!(&env, MarketError::InsufficientBalance);
        }

        // Remove listing atomically before external calls (checks-effects-interactions).
        Self::remove_listing(&env, property_id, stored.slot);

        // Transfer LAND from buyer to seller.
        land_client.transfer(&buyer, &listing.seller, &listing.price);

        // Transfer NFT from escrow (this contract) to buyer.
        let marketplace = env.current_contract_address();
        let nft_client = NftContractClient::new(&env, &nft);
        nft_client.transfer(&marketplace, &buyer, &property_id);

        Self::extend_instance_ttl(&env);

        // Emit PropertyBought event after successful state change.
        PropertyBought {
            property_id,
            buyer,
            seller: listing.seller,
            price: listing.price,
        }
        .publish(&env);
    }

    /// Cancel a listing and return the NFT to the seller.
    pub fn cancel(env: Env, seller: Address, property_id: u32) {
        seller.require_auth();

        let stored: StoredListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(property_id))
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotListed));
        let listing = stored.listing.clone();

        if listing.seller != seller {
            panic_with_error!(&env, MarketError::NotSeller);
        }

        let nft: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NotInitialized));

        Self::remove_listing(&env, property_id, stored.slot);

        // Return NFT from escrow to seller.
        let marketplace = env.current_contract_address();
        let nft_client = NftContractClient::new(&env, &nft);
        nft_client.transfer(&marketplace, &seller, &property_id);

        Self::extend_instance_ttl(&env);

        // Emit PropertyListingCancelled event after successful state change.
        PropertyListingCancelled {
            property_id,
            seller,
        }
        .publish(&env);
    }

    /// Return a single listing.
    pub fn get_listing(env: Env, property_id: u32) -> Option<Listing> {
        env.storage()
            .persistent()
            .get::<DataKey, StoredListing>(&DataKey::Listing(property_id))
            .map(|stored| stored.listing)
    }

    /// Return a paginated slice of active listings.
    ///
    /// Pages are served from a compact index: `offset`/`limit` select index
    /// slots, and each slot holds one active property id. Slots are filled in
    /// listing order, but when a listing is bought or cancelled the last slot
    /// is moved into the freed slot (swap-remove), so results stay in
    /// insertion order only until a removal happens. Callers that need a
    /// stable global order should sort the page themselves.
    ///
    /// `offset`/`limit` are clamped: any pair returns a valid (possibly empty)
    /// page and never panics.
    pub fn get_all_listings(env: Env, offset: u32, limit: u32) -> Vec<Listing> {
        let count = Self::listing_count(&env);
        let start = offset.min(count);
        let end = offset.saturating_add(limit).min(count);

        let mut result: Vec<Listing> = Vec::new(&env);
        for slot in start..end {
            let Some(property_id) = env
                .storage()
                .persistent()
                .get::<DataKey, u32>(&DataKey::IndexSlot(slot))
            else {
                continue;
            };
            if let Some(stored) = env
                .storage()
                .persistent()
                .get::<DataKey, StoredListing>(&DataKey::Listing(property_id))
            {
                result.push_back(stored.listing);
            }
        }
        result
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    fn listing_count(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ListingCount)
            .unwrap_or(0)
    }

    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(STORAGE_TTL, STORAGE_TTL);
    }

    /// Drop a listing and its index slot in constant time: the last active
    /// slot is moved into the freed slot, and the moved listing's stored slot
    /// is rewritten to match.
    fn remove_listing(env: &Env, property_id: u32, slot: u32) {
        env.storage()
            .persistent()
            .remove(&DataKey::Listing(property_id));
        env.storage().persistent().remove(&DataKey::IndexSlot(slot));

        let count = Self::listing_count(env);
        if slot >= count {
            return;
        }

        let last_slot = count - 1;
        if slot != last_slot {
            if let Some(moved_id) = env
                .storage()
                .persistent()
                .get::<DataKey, u32>(&DataKey::IndexSlot(last_slot))
            {
                env.storage()
                    .persistent()
                    .set(&DataKey::IndexSlot(slot), &moved_id);
                bump_persistent(env, &DataKey::IndexSlot(slot));

                if let Some(mut moved) = env
                    .storage()
                    .persistent()
                    .get::<DataKey, StoredListing>(&DataKey::Listing(moved_id))
                {
                    moved.slot = slot;
                    env.storage()
                        .persistent()
                        .set(&DataKey::Listing(moved_id), &moved);
                    bump_persistent(env, &DataKey::Listing(moved_id));
                }
            }
        }

        env.storage()
            .persistent()
            .remove(&DataKey::IndexSlot(last_slot));
        env.storage()
            .instance()
            .set(&DataKey::ListingCount, &last_slot);
        Self::extend_instance_ttl(env);
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    extern crate std;

    use super::*;
    use game_engine::calculate_accrued_income;
    use game_engine::constants::{
        BASE_RENTAL_RATE, EPOCH_LENGTH, MULTIPLIER_COMMERCIAL, MULTIPLIER_RESIDENTIAL,
    };
    use game_property_nft::{GamePropertyNft, GamePropertyNftClient};
    use soroban_sdk::{
        testutils::{
            storage::{Instance as _, Persistent as _},
            Address as _, Events as _, Ledger,
        },
        token::{StellarAssetClient, TokenClient},
        Address, Env, IntoVal, Symbol,
    };

    struct Setup<'a> {
        env: Env,
        treasury: Address,
        game_engine: Address,
        marketplace_id: Address,
        marketplace: GameMarketplaceClient<'a>,
        nft: GamePropertyNftClient<'a>,
        land_id: Address,
    }

    fn setup() -> Setup<'static> {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths();

        let treasury = Address::generate(&env);
        let game_engine = Address::generate(&env);
        let land_admin = Address::generate(&env);

        let nft_id = env.register(GamePropertyNft, (&treasury, &game_engine));
        let nft = GamePropertyNftClient::new(&env, &nft_id);

        let land_id = env.register_stellar_asset_contract_v2(land_admin).address();

        let marketplace_id = env.register(GameMarketplace, (&nft_id, &land_id));
        let marketplace = GameMarketplaceClient::new(&env, &marketplace_id);

        Setup {
            env,
            treasury,
            game_engine,
            marketplace_id,
            marketplace,
            nft,
            land_id,
        }
    }

    fn mint_land(s: &Setup, to: &Address, amount: i128) {
        StellarAssetClient::new(&s.env, &s.land_id).mint(to, &amount);
    }

    fn set_sequence(env: &Env, sequence: u64) {
        let mut ledger = env.ledger().get();
        ledger.sequence_number = sequence as u32;
        env.ledger().set(ledger);
    }

    /// Rent the tile has accrued at the current ledger, using the same formula
    /// as `GameEngine::get_accrued_income`.
    fn accrued(s: &Setup, property_id: u32) -> i128 {
        let prop = s.nft.get_property(&property_id);
        calculate_accrued_income(
            s.env.ledger().get().sequence_number as u64,
            prop.last_claimed_ledger,
            prop.level,
        )
    }

    #[test]
    fn test_list_takes_custody() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &0);
        s.marketplace.list(&s.treasury, &0, &1000);

        assert_eq!(s.nft.get_owner(&0), s.marketplace_id);
        let listing = s.marketplace.get_listing(&0).unwrap();
        assert_eq!(listing.seller, s.treasury);
        assert_eq!(listing.price, 1000);
    }

    #[test]
    fn test_buy_transfers_nft_and_land() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 2000);

        s.nft.approve(&s.treasury, &s.marketplace_id, &1);
        s.marketplace.list(&s.treasury, &1, &500);
        s.marketplace.buy(&buyer, &1);

        assert_eq!(s.nft.get_owner(&1), buyer);
        assert!(s.marketplace.get_listing(&1).is_none());

        let land = TokenClient::new(&s.env, &s.land_id);
        assert_eq!(land.balance(&buyer), 1500);
        assert_eq!(land.balance(&s.treasury), 500);
    }

    #[test]
    fn test_cancel_returns_nft_to_seller() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &2);
        s.marketplace.list(&s.treasury, &2, &300);
        s.marketplace.cancel(&s.treasury, &2);

        assert_eq!(s.nft.get_owner(&2), s.treasury);
        assert!(s.marketplace.get_listing(&2).is_none());
    }

    #[test]
    fn test_double_sell_prevented() {
        let s = setup();
        let buyer1 = Address::generate(&s.env);
        let buyer2 = Address::generate(&s.env);
        mint_land(&s, &buyer1, 1000);
        mint_land(&s, &buyer2, 1000);

        s.nft.approve(&s.treasury, &s.marketplace_id, &3);
        s.marketplace.list(&s.treasury, &3, &100);
        s.marketplace.buy(&buyer1, &3);

        let result = s.marketplace.try_buy(&buyer2, &3);
        assert_eq!(result, Err(Ok(MarketError::NotListed.into())));
        assert_eq!(s.nft.get_owner(&3), buyer1);
    }

    #[test]
    fn test_buy_insufficient_balance_leaves_listing_intact() {
        let s = setup();
        let broke_buyer = Address::generate(&s.env);

        s.nft.approve(&s.treasury, &s.marketplace_id, &4);
        s.marketplace.list(&s.treasury, &4, &999);

        let result = s.marketplace.try_buy(&broke_buyer, &4);
        assert_eq!(result, Err(Ok(MarketError::InsufficientBalance.into())));

        assert!(s.marketplace.get_listing(&4).is_some());
        assert_eq!(s.nft.get_owner(&4), s.marketplace_id);
    }

    #[test]
    fn test_cancel_by_non_seller_fails() {
        let s = setup();
        let attacker = Address::generate(&s.env);

        s.nft.approve(&s.treasury, &s.marketplace_id, &5);
        s.marketplace.list(&s.treasury, &5, &100);

        let result = s.marketplace.try_cancel(&attacker, &5);
        assert_eq!(result, Err(Ok(MarketError::NotSeller.into())));
    }

    #[test]
    fn test_get_all_listings_pagination() {
        let s = setup();
        for id in 0..5_u32 {
            s.nft.approve(&s.treasury, &s.marketplace_id, &id);
            s.marketplace
                .list(&s.treasury, &id, &((id + 1) as i128 * 100));
        }

        assert_eq!(s.marketplace.get_all_listings(&0, &3).len(), 3);
        assert_eq!(s.marketplace.get_all_listings(&3, &3).len(), 2);
    }

    #[test]
    fn test_list_already_listed_fails() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &6);
        s.marketplace.list(&s.treasury, &6, &100);

        let result = s.marketplace.try_list(&s.treasury, &6, &200);
        assert_eq!(result, Err(Ok(MarketError::AlreadyListed.into())));
    }

    // ── constructor ───────────────────────────────────────────────────────────

    #[test]
    fn test_constructor_configures_contracts_and_starts_with_no_listings() {
        let s = setup();

        assert!(s.marketplace.get_listing(&0).is_none());
        assert_eq!(s.marketplace.get_all_listings(&0, &10).len(), 0);
        // Configured NFT and LAND contracts are wired at registration.
        s.nft.approve(&s.treasury, &s.marketplace_id, &0);
        s.marketplace.list(&s.treasury, &0, &500);
        assert_eq!(s.marketplace.get_listing(&0).unwrap().seller, s.treasury);
    }

    // ── list ──────────────────────────────────────────────────────────────────

    #[test]
    fn test_list_without_nft_approval_fails() {
        let s = setup();

        // No `approve` call: the escrow `transfer_from` is rejected by the NFT
        // contract, so the marketplace must not record a listing either.
        let result = s.marketplace.try_list(&s.treasury, &8, &100);
        assert!(result.is_err());

        assert!(s.marketplace.get_listing(&8).is_none());
        assert_eq!(s.nft.get_owner(&8), s.treasury);
    }

    #[test]
    fn test_list_by_non_owner_fails() {
        let s = setup();
        let attacker = Address::generate(&s.env);

        let result = s.marketplace.try_list(&attacker, &9, &100);
        assert!(result.is_err());

        assert!(s.marketplace.get_listing(&9).is_none());
        assert_eq!(s.nft.get_owner(&9), s.treasury);
    }

    #[test]
    fn test_list_requires_seller_auth() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &10);

        s.env.set_auths(&[]);
        let result = s.marketplace.try_list(&s.treasury, &10, &100);
        assert!(result.is_err());

        assert!(s.marketplace.get_listing(&10).is_none());
    }

    // ── buy ───────────────────────────────────────────────────────────────────

    #[test]
    fn test_buy_nonexistent_listing_fails() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 1000);

        let result = s.marketplace.try_buy(&buyer, &11);
        assert_eq!(result, Err(Ok(MarketError::NotListed.into())));
    }

    #[test]
    fn test_buy_with_exact_balance_succeeds() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 250);

        s.nft.approve(&s.treasury, &s.marketplace_id, &12);
        s.marketplace.list(&s.treasury, &12, &250);
        s.marketplace.buy(&buyer, &12);

        assert_eq!(s.nft.get_owner(&12), buyer);
        assert_eq!(TokenClient::new(&s.env, &s.land_id).balance(&buyer), 0);
    }

    #[test]
    fn test_buy_removes_listing_from_index() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 1000);

        for id in 13..16_u32 {
            s.nft.approve(&s.treasury, &s.marketplace_id, &id);
            s.marketplace.list(&s.treasury, &id, &100);
        }
        s.marketplace.buy(&buyer, &14);

        let remaining = s.marketplace.get_all_listings(&0, &10);
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining.get(0).unwrap().property_id, 13);
        assert_eq!(remaining.get(1).unwrap().property_id, 15);
    }

    #[test]
    fn test_buy_requires_buyer_auth() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 1000);

        s.nft.approve(&s.treasury, &s.marketplace_id, &16);
        s.marketplace.list(&s.treasury, &16, &100);

        s.env.set_auths(&[]);
        let result = s.marketplace.try_buy(&buyer, &16);
        assert!(result.is_err());

        assert!(s.marketplace.get_listing(&16).is_some());
        assert_eq!(s.nft.get_owner(&16), s.marketplace_id);
    }

    // ── cancel ────────────────────────────────────────────────────────────────

    #[test]
    fn test_cancel_nonexistent_listing_fails() {
        let s = setup();

        let result = s.marketplace.try_cancel(&s.treasury, &17);
        assert_eq!(result, Err(Ok(MarketError::NotListed.into())));
    }

    #[test]
    fn test_cancel_twice_fails() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &18);
        s.marketplace.list(&s.treasury, &18, &100);
        s.marketplace.cancel(&s.treasury, &18);

        let result = s.marketplace.try_cancel(&s.treasury, &18);
        assert_eq!(result, Err(Ok(MarketError::NotListed.into())));
        assert_eq!(s.nft.get_owner(&18), s.treasury);
    }

    #[test]
    fn test_cancel_requires_seller_auth() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &19);
        s.marketplace.list(&s.treasury, &19, &100);

        s.env.set_auths(&[]);
        let result = s.marketplace.try_cancel(&s.treasury, &19);
        assert!(result.is_err());

        assert!(s.marketplace.get_listing(&19).is_some());
        assert_eq!(s.nft.get_owner(&19), s.marketplace_id);
    }

    #[test]
    fn test_cancel_removes_listing_from_index_and_allows_relisting() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &20);
        s.marketplace.list(&s.treasury, &20, &100);
        s.marketplace.cancel(&s.treasury, &20);

        assert_eq!(s.marketplace.get_all_listings(&0, &10).len(), 0);

        // Re-listing the same property must succeed after a cancellation.
        s.nft.approve(&s.treasury, &s.marketplace_id, &20);
        s.marketplace.list(&s.treasury, &20, &200);

        assert_eq!(s.marketplace.get_listing(&20).unwrap().price, 200);
        assert_eq!(s.marketplace.get_all_listings(&0, &10).len(), 1);
    }

    #[test]
    fn test_cancel_by_non_seller_leaves_nft_in_escrow() {
        let s = setup();
        let alice = Address::generate(&s.env);
        s.nft.transfer(&s.treasury, &alice, &21);
        s.nft.approve(&alice, &s.marketplace_id, &21);
        s.marketplace.list(&alice, &21, &100);

        let result = s.marketplace.try_cancel(&s.treasury, &21);
        assert_eq!(result, Err(Ok(MarketError::NotSeller.into())));

        assert_eq!(s.nft.get_owner(&21), s.marketplace_id);
        assert_eq!(s.marketplace.get_listing(&21).unwrap().seller, alice);
    }

    // ── get_listing / get_all_listings ────────────────────────────────────────

    #[test]
    fn test_get_listing_returns_none_when_not_listed() {
        let s = setup();

        assert!(s.marketplace.get_listing(&22).is_none());
    }

    #[test]
    fn test_get_all_listings_edge_offsets_and_limits() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &23);
        s.marketplace.list(&s.treasury, &23, &100);

        // Zero limit, offset at the end, and offset past the end are all empty.
        assert_eq!(s.marketplace.get_all_listings(&0, &0).len(), 0);
        assert_eq!(s.marketplace.get_all_listings(&1, &10).len(), 0);
        assert_eq!(s.marketplace.get_all_listings(&99, &10).len(), 0);

        // A limit larger than the number of listings is clamped.
        assert_eq!(s.marketplace.get_all_listings(&0, &100).len(), 1);
    }

    // ── issue #1205: storage scale, price validation, pagination ─────────────

    #[test]
    fn test_list_all_400_tiles_succeeds() {
        let s = setup();
        for id in 0..400_u32 {
            s.nft.approve(&s.treasury, &s.marketplace_id, &id);
            s.marketplace.list(&s.treasury, &id, &100);
        }

        // Spot-check the first and last tile plus two pages. Pages are kept
        // small on purpose: a single invocation may only touch a limited
        // number of ledger entries, so one giant page is not a realistic call.
        assert!(s.marketplace.get_listing(&0).is_some());
        assert!(s.marketplace.get_listing(&399).is_some());
        assert_eq!(s.nft.get_owner(&399), s.marketplace_id);
        assert_eq!(s.marketplace.get_all_listings(&0, &40).len(), 40);
        assert_eq!(s.marketplace.get_all_listings(&360, &40).len(), 40);
        assert!(s.marketplace.get_all_listings(&400, &40).is_empty());
    }

    #[test]
    fn test_buy_write_bytes_stay_flat_at_scale() {
        // Case A: one active listing.
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 1_000_000);
        s.nft.approve(&s.treasury, &s.marketplace_id, &0);
        s.marketplace.list(&s.treasury, &0, &100);
        s.env.cost_estimate().budget().reset_unlimited();
        s.marketplace.buy(&buyer, &0);
        let cpu_1 = s.env.cost_estimate().budget().cpu_instruction_cost();
        let res_1 = s.env.cost_estimate().resources();

        // Case B: 300 active listings, buy the middle one.
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 1_000_000);
        for id in 0..300_u32 {
            s.nft.approve(&s.treasury, &s.marketplace_id, &id);
            s.marketplace.list(&s.treasury, &id, &100);
        }
        s.env.cost_estimate().budget().reset_unlimited();
        s.marketplace.buy(&buyer, &150);
        let cpu_300 = s.env.cost_estimate().budget().cpu_instruction_cost();
        let res_300 = s.env.cost_estimate().resources();

        std::println!(
            "AFTER buy: 1 listing cpu={} write_bytes={} | 300 listings cpu={} write_bytes={} | cpu ratio={:.2}x bytes ratio={:.2}x",
            cpu_1,
            res_1.write_bytes,
            cpu_300,
            res_300.write_bytes,
            cpu_300 as f64 / cpu_1 as f64,
            res_300.write_bytes as f64 / res_1.write_bytes as f64,
        );

        // The marketplace no longer rewrites the order book on `buy`, so the
        // bytes it writes stay bounded. With the listings in instance storage
        // this measured 56,424 bytes and 40x at 300 listings; the residual
        // growth now comes from `game-property-nft`, whose per-owner index is
        // rewritten on every transfer (the escrow owns every listed tile).
        assert!(
            res_300.write_bytes <= res_1.write_bytes * 5,
            "write_300={} write_1={}",
            res_300.write_bytes,
            res_1.write_bytes
        );
        assert!(
            res_300.write_bytes <= 20_000,
            "write_300={}",
            res_300.write_bytes
        );

        // CPU is deliberately not used as a scaling proof here: the test host
        // charges per-access costs proportional to the total state a test
        // created, so every call (even a plain `nft.get_owner`) gets more
        // expensive as listings are added. Instead this is a regression guard
        // against the old marketplace that rewrote the whole order book on
        // every `buy`: that implementation measured 11,377,627 CPU in case B
        // before rent checkpoints existed.
        //
        // Since issue #1325 every transfer also reads and writes the tile's
        // rent checkpoint in `game-property-nft`. That only adds work to the
        // old implementation, so comparing against its measured cost still
        // fails it, while the index-based implementation with checkpoints
        // measures 10,625,129 and stays below the line. The write-bytes
        // assertions above remain the primary flat-storage proof.
        const INSTANCE_ORDER_BOOK_CPU: u64 = 11_377_627;
        assert!(cpu_300 < INSTANCE_ORDER_BOOK_CPU, "cpu_300={cpu_300}");
    }

    #[test]
    fn test_list_rejects_non_positive_price() {
        let s = setup();

        let zero = s.marketplace.try_list(&s.treasury, &0, &0);
        assert_eq!(zero, Err(Ok(MarketError::InvalidPrice.into())));

        let negative = s.marketplace.try_list(&s.treasury, &0, &-5);
        assert_eq!(negative, Err(Ok(MarketError::InvalidPrice.into())));

        // The NFT must not have been taken into escrow for a rejected listing.
        assert!(s.marketplace.get_listing(&0).is_none());
        assert_eq!(s.nft.get_owner(&0), s.treasury);
    }

    #[test]
    fn test_get_all_listings_large_values_do_not_panic() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &30);
        s.marketplace.list(&s.treasury, &30, &100);

        // `offset + limit` can no longer overflow: the page is clamped.
        let overflow_page = s
            .marketplace
            .try_get_all_listings(&1, &u32::MAX)
            .unwrap()
            .unwrap();
        assert_eq!(overflow_page.len(), 0);

        assert_eq!(s.marketplace.get_all_listings(&0, &u32::MAX).len(), 1);
        assert_eq!(
            s.marketplace.get_all_listings(&u32::MAX, &u32::MAX).len(),
            0
        );
    }

    #[test]
    fn test_listings_and_instance_have_extended_ttls() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &31);
        s.marketplace.list(&s.treasury, &31, &100);
        let (listing_ttl, index_ttl, instance_ttl) = s.env.as_contract(&s.marketplace_id, || {
            (
                s.env.storage().persistent().get_ttl(&DataKey::Listing(31)),
                s.env.storage().persistent().get_ttl(&DataKey::IndexSlot(0)),
                s.env.storage().instance().get_ttl(),
            )
        });

        assert!(listing_ttl >= STORAGE_TTL, "listing ttl {listing_ttl}");
        assert!(index_ttl >= STORAGE_TTL, "index ttl {index_ttl}");
        assert!(instance_ttl >= STORAGE_TTL, "instance ttl {instance_ttl}");
    }

    #[test]
    fn test_get_all_listings_returns_each_seller_and_price() {
        let s = setup();
        let alice = Address::generate(&s.env);
        s.nft.transfer(&s.treasury, &alice, &24);

        s.nft.approve(&alice, &s.marketplace_id, &24);
        s.marketplace.list(&alice, &24, &777);
        s.nft.approve(&s.treasury, &s.marketplace_id, &25);
        s.marketplace.list(&s.treasury, &25, &888);

        let all = s.marketplace.get_all_listings(&0, &10);
        assert_eq!(all.len(), 2);

        let first = all.get(0).unwrap();
        assert_eq!(first.seller, alice);
        assert_eq!(first.property_id, 24);
        assert_eq!(first.price, 777);

        let second = all.get(1).unwrap();
        assert_eq!(second.seller, s.treasury);
        assert_eq!(second.property_id, 25);
        assert_eq!(second.price, 888);
    }

    // ── issue #1325: rent is reset on every ownership change ──────────────────

    #[test]
    fn test_buy_resets_rental_accrual_for_buyer() {
        let s = setup();
        let bob = Address::generate(&s.env);
        let carol = Address::generate(&s.env);
        mint_land(&s, &carol, 1_000);

        s.nft.transfer(&s.treasury, &bob, &40);
        s.nft.set_improvement_level(&s.game_engine, &40, &2);
        let (num, den) = MULTIPLIER_COMMERCIAL;

        // Bob holds a commercial tile for 5 epochs and never claims.
        set_sequence(&s.env, 5 * EPOCH_LENGTH);
        assert_eq!(accrued(&s, 40), BASE_RENTAL_RATE * num / den * 5);

        s.nft.approve(&bob, &s.marketplace_id, &40);
        s.marketplace.list(&bob, &40, &100);

        // Listing checkpoints the tile: Bob forfeits the backlog.
        assert_eq!(accrued(&s, 40), 0);
        assert_eq!(s.nft.get_property(&40).level, 2);

        // Escrow time never accrues, and the buyer starts at the sale ledger.
        set_sequence(&s.env, 8 * EPOCH_LENGTH);
        s.marketplace.buy(&carol, &40);

        let prop = s.nft.get_property(&40);
        assert_eq!(prop.owner, carol);
        assert_eq!(prop.level, 2);
        assert_eq!(prop.last_claimed_ledger, 8 * EPOCH_LENGTH);
        assert_eq!(accrued(&s, 40), 0);

        // Half an epoch later there is still nothing to collect.
        set_sequence(&s.env, 8 * EPOCH_LENGTH + EPOCH_LENGTH / 2);
        assert_eq!(accrued(&s, 40), 0);

        // One full epoch after the purchase pays exactly one epoch.
        set_sequence(&s.env, 9 * EPOCH_LENGTH);
        assert_eq!(accrued(&s, 40), BASE_RENTAL_RATE * num / den);
    }

    #[test]
    fn test_cancel_does_not_pay_rent_for_escrow_period() {
        let s = setup();
        let seller = Address::generate(&s.env);

        s.nft.transfer(&s.treasury, &seller, &41);
        s.nft.set_improvement_level(&s.game_engine, &41, &1);
        let (num, den) = MULTIPLIER_RESIDENTIAL;

        // Two epochs of rent are pending when the seller lists the tile.
        set_sequence(&s.env, 2 * EPOCH_LENGTH);
        assert_eq!(accrued(&s, 41), BASE_RENTAL_RATE * num / den * 2);

        s.nft.approve(&seller, &s.marketplace_id, &41);
        s.marketplace.list(&seller, &41, &300);

        // Three epochs pass while the tile sits in escrow, then it comes back.
        set_sequence(&s.env, 5 * EPOCH_LENGTH);
        s.marketplace.cancel(&seller, &41);

        let prop = s.nft.get_property(&41);
        assert_eq!(prop.owner, seller);
        assert_eq!(prop.level, 1);
        assert_eq!(prop.last_claimed_ledger, 5 * EPOCH_LENGTH);

        // No rent is payable for the escrow period.
        assert_eq!(accrued(&s, 41), 0);

        // Accrual restarts from the cancellation ledger at the kept level.
        set_sequence(&s.env, 6 * EPOCH_LENGTH);
        assert_eq!(accrued(&s, 41), BASE_RENTAL_RATE * num / den);
    }

    // ── events ───────────────────────────────────────────────────────────────

    #[test]
    fn test_list_emits_property_listed_event() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &0);
        s.marketplace.list(&s.treasury, &0, &1000);

        assert_eq!(
            s.env.events().all().filter_by_contract(&s.marketplace_id),
            soroban_sdk::vec![
                &s.env,
                (
                    s.marketplace_id.clone(),
                    (
                        Symbol::new(&s.env, "PropertyListed"),
                        0_u32,
                        s.treasury.clone()
                    )
                        .into_val(&s.env),
                    1000_i128.into_val(&s.env),
                )
            ]
        );
    }

    #[test]
    fn test_buy_emits_property_bought_event() {
        let s = setup();
        let buyer = Address::generate(&s.env);
        mint_land(&s, &buyer, 2000);

        s.nft.approve(&s.treasury, &s.marketplace_id, &1);
        s.marketplace.list(&s.treasury, &1, &500);
        s.marketplace.buy(&buyer, &1);

        assert_eq!(
            s.env.events().all().filter_by_contract(&s.marketplace_id),
            soroban_sdk::vec![
                &s.env,
                (
                    s.marketplace_id.clone(),
                    (
                        Symbol::new(&s.env, "PropertyBought"),
                        1_u32,
                        buyer.clone(),
                        s.treasury.clone()
                    )
                        .into_val(&s.env),
                    500_i128.into_val(&s.env),
                )
            ]
        );
    }

    #[test]
    fn test_cancel_emits_property_listing_cancelled_event() {
        let s = setup();
        s.nft.approve(&s.treasury, &s.marketplace_id, &2);
        s.marketplace.list(&s.treasury, &2, &300);
        s.marketplace.cancel(&s.treasury, &2);

        assert_eq!(
            s.env.events().all().filter_by_contract(&s.marketplace_id),
            soroban_sdk::vec![
                &s.env,
                (
                    s.marketplace_id.clone(),
                    (
                        Symbol::new(&s.env, "PropertyListingCancelled"),
                        2_u32,
                        s.treasury.clone()
                    )
                        .into_val(&s.env),
                    ().into_val(&s.env),
                )
            ]
        );
    }
}
