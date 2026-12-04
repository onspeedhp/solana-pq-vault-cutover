#![cfg_attr(target_os = "solana", no_std)]

use pinocchio::{
    account_info::AccountInfo,
    entrypoint,
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::{try_find_program_address, Pubkey},
    sysvars::{rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};
use solana_falcon512::{
    Falcon512Pubkey, Falcon512Signature, FALCON_512_PUBKEY_LEN, FALCON_512_SIGNATURE_LEN,
};
use solana_sha256_hasher::hashv;
use solana_xmss::{Signature as XmssSignature, VerifyingKey as XmssKey};

entrypoint!(process_instruction, 3);

const VAULT_SEED: &[u8] = b"pq-vault";
const SPEND_DOMAIN: &[u8] = b"pq-vault/spend/v1";
const CUTOVER_DOMAIN: &[u8] = b"pq-vault/cutover/v1";
const MAGIC: &[u8; 4] = b"PQV1";
const FALCON: u8 = 1;
const XMSS: u8 = 2;
const INSTANCE_LEN: usize = 16;
const INITIAL_DEPOSIT: u64 = 5_000_000;

const SCHEME: usize = 4;
const EPOCH: usize = 5;
const NONCE: usize = 9;
const NEXT_LEAF: usize = 17;
const FALCON_KEY: usize = 21;
const XMSS_KEY: usize = FALCON_KEY + FALCON_512_PUBKEY_LEN;
const VAULT_LEN: usize = XMSS_KEY + XmssKey::BYTE_LEN;
const SPEND_HEADER_LEN: usize = 1 + 4 + 8 + 8;
const CUTOVER_HEADER_LEN: usize = 4;

#[repr(u32)]
enum VaultError {
    StaleEpoch = 0x7100,
    InactiveScheme = 0x7101,
    StaleNonce = 0x7102,
    InvalidSignature = 0x7103,
    CutoverAlreadyComplete = 0x7104,
    UsedXmssLeaf = 0x7105,
    InvalidRecipient = 0x7106,
}

impl From<VaultError> for ProgramError {
    fn from(error: VaultError) -> Self {
        Self::Custom(error as u32)
    }
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    match data.split_first() {
        Some((0, body)) => initialize(program_id, accounts, body),
        Some((1, body)) => spend(program_id, accounts, body),
        Some((2, body)) => cutover(program_id, accounts, body),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn initialize(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [payer, vault, system_program] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !payer.is_writable() || !vault.is_writable() || system_program.key() != &pinocchio_system::ID
    {
        return Err(ProgramError::InvalidArgument);
    }
    if !vault.is_owned_by(&pinocchio_system::ID) || vault.data_len() != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let (instance, keys) = data
        .split_at_checked(INSTANCE_LEN)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let (falcon, xmss) = keys
        .split_at_checked(FALCON_512_PUBKEY_LEN)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let falcon_key = Falcon512Pubkey::<false>::try_from_slice(falcon)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    // Reject an invalid wire key at enrollment. The demo stores the raw encoding.
    falcon_key
        .try_prepare_pubkey()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    XmssKey::ref_from_bytes(xmss).map_err(|_| ProgramError::InvalidInstructionData)?;

    let (address, bump) =
        try_find_program_address(&[VAULT_SEED, payer.key(), instance], program_id)
            .ok_or(ProgramError::InvalidSeeds)?;
    if &address != vault.key() {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [bump];
    let seeds = [
        Seed::from(VAULT_SEED),
        Seed::from(payer.key()),
        Seed::from(instance),
        Seed::from(&bump),
    ];
    let pda_signer = [Signer::from(&seeds)];
    let rent = Rent::get()?.minimum_balance(VAULT_LEN);
    // Top up rent separately so a pre-funded PDA remains initializable.
    let funding = rent
        .saturating_sub(vault.lamports())
        .checked_add(INITIAL_DEPOSIT)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    Transfer {
        from: payer,
        to: vault,
        lamports: funding,
    }
    .invoke()?;
    Allocate {
        account: vault,
        space: VAULT_LEN as u64,
    }
    .invoke_signed(&pda_signer)?;
    Assign {
        account: vault,
        owner: program_id,
    }
    .invoke_signed(&pda_signer)?;

    let mut state = vault.try_borrow_mut_data()?;
    state[..MAGIC.len()].copy_from_slice(MAGIC);
    state[SCHEME] = FALCON;
    state[FALCON_KEY..XMSS_KEY].copy_from_slice(falcon);
    state[XMSS_KEY..].copy_from_slice(xmss);
    Ok(())
}

fn spend(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [vault, recipient] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !recipient.is_writable() || recipient.key() == vault.key() {
        return Err(VaultError::InvalidRecipient.into());
    }
    let (header, signature) = data
        .split_at_checked(SPEND_HEADER_LEN)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let scheme = header[0];
    let epoch = read_u32(header, 1)?;
    let nonce = read_u64(header, 5)?;
    let amount = read_u64(header, 13)?;
    if amount == 0 {
        return Err(ProgramError::InvalidArgument);
    }
    let mut state = vault_data(program_id, vault)?;
    check_epoch(&state, epoch)?;
    if state[SCHEME] != scheme {
        return Err(VaultError::InactiveScheme.into());
    }
    if read_u64(&state, NONCE)? != nonce {
        return Err(VaultError::StaleNonce.into());
    }

    let next_nonce = nonce
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    let remaining = vault
        .lamports()
        .checked_sub(amount)
        .ok_or(ProgramError::InsufficientFunds)?;
    if remaining < Rent::get()?.minimum_balance(VAULT_LEN) {
        return Err(ProgramError::InsufficientFunds);
    }
    let recipient_balance = recipient
        .lamports()
        .checked_add(amount)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    let digest = hashv(&[
        SPEND_DOMAIN,
        program_id,
        vault.key(),
        recipient.key(),
        header,
    ])
    .to_bytes();
    let next_leaf = match scheme {
        FALCON => {
            verify_falcon(&state, &digest, signature)?;
            None
        }
        XMSS => Some(verify_xmss(&state, &digest, signature)?),
        _ => return Err(VaultError::InactiveScheme.into()),
    };
    let mut vault_lamports = vault.try_borrow_mut_lamports()?;
    let mut recipient_lamports = recipient.try_borrow_mut_lamports()?;
    *vault_lamports = remaining;
    *recipient_lamports = recipient_balance;
    write_u64(&mut state, NONCE, next_nonce);
    if let Some(leaf) = next_leaf {
        write_u32(&mut state, NEXT_LEAF, leaf);
    }
    Ok(())
}

fn cutover(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [vault] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (header, signature) = data
        .split_at_checked(CUTOVER_HEADER_LEN)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let epoch = read_u32(header, 0)?;
    let mut state = vault_data(program_id, vault)?;
    check_epoch(&state, epoch)?;
    if state[SCHEME] != FALCON {
        return Err(VaultError::CutoverAlreadyComplete.into());
    }
    let digest = hashv(&[CUTOVER_DOMAIN, program_id, vault.key(), header]).to_bytes();
    let next_leaf = verify_xmss(&state, &digest, signature)?;
    let next_epoch = epoch
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    state[SCHEME] = XMSS;
    write_u32(&mut state, EPOCH, next_epoch);
    write_u32(&mut state, NEXT_LEAF, next_leaf);
    Ok(())
}

fn vault_data<'a>(
    program_id: &Pubkey,
    vault: &'a AccountInfo,
) -> Result<pinocchio::account_info::RefMut<'a, [u8]>, ProgramError> {
    if !vault.is_writable() || !vault.is_owned_by(program_id) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let state = vault.try_borrow_mut_data()?;
    if state.len() != VAULT_LEN || &state[..MAGIC.len()] != MAGIC {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(state)
}

fn check_epoch(state: &[u8], epoch: u32) -> ProgramResult {
    if read_u32(state, EPOCH)? != epoch {
        return Err(VaultError::StaleEpoch.into());
    }
    Ok(())
}

fn verify_falcon(state: &[u8], digest: &[u8; 32], signature: &[u8]) -> ProgramResult {
    if signature.len() != FALCON_512_SIGNATURE_LEN {
        return Err(VaultError::InvalidSignature.into());
    }
    let key = Falcon512Pubkey::<false>::try_from_slice(&state[FALCON_KEY..XMSS_KEY])
        .map_err(|_| VaultError::InvalidSignature)?;
    let signature =
        Falcon512Signature::try_from_slice(signature).map_err(|_| VaultError::InvalidSignature)?;
    if !signature.verify(digest, key) {
        return Err(VaultError::InvalidSignature.into());
    }
    Ok(())
}

fn verify_xmss(state: &[u8], digest: &[u8; 32], signature: &[u8]) -> Result<u32, ProgramError> {
    let key =
        XmssKey::ref_from_bytes(&state[XMSS_KEY..]).map_err(|_| VaultError::InvalidSignature)?;
    let signature =
        XmssSignature::ref_from_bytes(signature).map_err(|_| VaultError::InvalidSignature)?;
    let leaf = signature.leaf();
    if leaf < read_u32(state, NEXT_LEAF)? {
        return Err(VaultError::UsedXmssLeaf.into());
    }
    key.verify(digest, signature)
        .map_err(|_| VaultError::InvalidSignature)?;
    leaf.checked_add(1).ok_or(ProgramError::ArithmeticOverflow)
}

fn read_u32(bytes: &[u8], offset: usize) -> Result<u32, ProgramError> {
    let field = bytes
        .get(offset..offset + 4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    Ok(u32::from_le_bytes(
        field
            .try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?,
    ))
}

fn read_u64(bytes: &[u8], offset: usize) -> Result<u64, ProgramError> {
    let field = bytes
        .get(offset..offset + 8)
        .ok_or(ProgramError::InvalidInstructionData)?;
    Ok(u64::from_le_bytes(
        field
            .try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?,
    ))
}

fn write_u32(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn write_u64(bytes: &mut [u8], offset: usize, value: u64) {
    bytes[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}
