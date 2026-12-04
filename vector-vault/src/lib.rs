#![cfg_attr(target_os = "solana", no_std)]

use pinocchio::{
    account_info::{AccountInfo, RefMut},
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::{try_find_program_address, Pubkey},
    sysvars::{rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};

pinocchio::program_entrypoint!(process_instruction, 6);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();

const VAULT_SEED: &[u8] = b"vector-vault";
const MAGIC: &[u8; 4] = b"PQVV";
const INITIAL_DEPOSIT: u64 = 5_000_000;
const EPOCH: core::ops::Range<usize> = 4..8;
const NONCE: core::ops::Range<usize> = 8..16;
const VECTOR_PROGRAM: core::ops::Range<usize> = 16..48;
const INITIAL_AUTHORITY: core::ops::Range<usize> = 48..80;
const RECOVERY_AUTHORITY: core::ops::Range<usize> = 80..112;
const VAULT_LEN: usize = 112;

const STALE_EPOCH: u32 = 0x7100;
const INACTIVE_AUTHORITY: u32 = 0x7101;
const STALE_NONCE: u32 = 0x7102;
const CUTOVER_ALREADY_COMPLETE: u32 = 0x7104;
const INVALID_RECIPIENT: u32 = 0x7106;

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    match data.split_first() {
        Some((0, instance)) => initialize(program_id, accounts, instance),
        Some((1, body)) => spend(program_id, accounts, body),
        Some((2, body)) => cutover(program_id, accounts, body),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn initialize(program_id: &Pubkey, accounts: &[AccountInfo], instance: &[u8]) -> ProgramResult {
    let [payer, vault, system, vector, initial, recovery] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if instance.len() != 16
        || !payer.is_writable()
        || !vault.is_writable()
        || system.key() != &pinocchio_system::ID
        || !vector.executable()
        || vector.key() == program_id
        || initial.key() == recovery.key()
        || !initial.is_owned_by(vector.key())
        || !recovery.is_owned_by(vector.key())
    {
        return Err(ProgramError::InvalidArgument);
    }
    if !vault.is_owned_by(&pinocchio_system::ID) || vault.data_len() != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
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
    let signers = [Signer::from(&seeds)];
    // A prefunded PDA still needs its reserve topped up before allocation.
    let funding = Rent::get()?
        .minimum_balance(VAULT_LEN)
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
    .invoke_signed(&signers)?;
    Assign {
        account: vault,
        owner: program_id,
    }
    .invoke_signed(&signers)?;
    let mut state = vault.try_borrow_mut_data()?;
    state[..MAGIC.len()].copy_from_slice(MAGIC);
    state[VECTOR_PROGRAM].copy_from_slice(vector.key());
    state[INITIAL_AUTHORITY].copy_from_slice(initial.key());
    state[RECOVERY_AUTHORITY].copy_from_slice(recovery.key());
    Ok(())
}

fn spend(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [vault, authority, recipient] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (epoch, nonce, amount) = unpack_spend(data)?;
    if !recipient.is_writable() || recipient.key() == vault.key() {
        return Err(ProgramError::Custom(INVALID_RECIPIENT));
    }
    if amount == 0 {
        return Err(ProgramError::InvalidArgument);
    }
    let mut state = vault_data(program_id, vault)?;
    let current_epoch = check_epoch(&state, epoch)?;
    let active = match current_epoch {
        0 => INITIAL_AUTHORITY,
        1 => RECOVERY_AUTHORITY,
        _ => return Err(ProgramError::InvalidAccountData),
    };
    require_authority(&state, authority, active)?;
    if state[NONCE] != nonce.to_le_bytes() {
        return Err(ProgramError::Custom(STALE_NONCE));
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
    let received = recipient
        .lamports()
        .checked_add(amount)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    *vault.try_borrow_mut_lamports()? = remaining;
    *recipient.try_borrow_mut_lamports()? = received;
    state[NONCE].copy_from_slice(&next_nonce.to_le_bytes());
    Ok(())
}

fn cutover(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [vault, recovery] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if data.len() != EPOCH.len() {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut state = vault_data(program_id, vault)?;
    let epoch = check_epoch(&state, data)?;
    if epoch != 0 {
        return Err(ProgramError::Custom(CUTOVER_ALREADY_COMPLETE));
    }
    require_authority(&state, recovery, RECOVERY_AUTHORITY)?;
    state[EPOCH].copy_from_slice(&1u32.to_le_bytes());
    Ok(())
}

fn vault_data<'a>(
    program_id: &Pubkey,
    vault: &'a AccountInfo,
) -> Result<RefMut<'a, [u8]>, ProgramError> {
    if !vault.is_writable() || !vault.is_owned_by(program_id) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let state = vault.try_borrow_mut_data()?;
    if state.len() != VAULT_LEN || &state[..MAGIC.len()] != MAGIC {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(state)
}

fn check_epoch(state: &[u8], incoming: &[u8]) -> Result<u32, ProgramError> {
    let current = state[EPOCH]
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if incoming != current {
        return Err(ProgramError::Custom(STALE_EPOCH));
    }
    Ok(u32::from_le_bytes(current))
}

fn require_authority(
    state: &[u8],
    authority: &AccountInfo,
    expected: core::ops::Range<usize>,
) -> ProgramResult {
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    // The enrollments are immutable. Only Vector can sign for these PDAs.
    let owner = state[VECTOR_PROGRAM]
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if !authority.is_owned_by(&owner) || authority.key() != &state[expected] {
        return Err(ProgramError::Custom(INACTIVE_AUTHORITY));
    }
    Ok(())
}

fn unpack_spend(data: &[u8]) -> Result<(&[u8], u64, u64), ProgramError> {
    if data.len() != 20 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let nonce = data[4..12]
        .try_into()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    let amount = data[12..]
        .try_into()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    Ok((
        &data[..4],
        u64::from_le_bytes(nonce),
        u64::from_le_bytes(amount),
    ))
}
