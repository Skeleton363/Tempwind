/*
 * \KnownDlls at boot (docs/design/wine-unix.md, section 8, "`\KnownDlls`
 * (M5)"): our copy of wineboot's create_known_dlls
 * (programs/wineboot/wineboot.c L997-1053), which the wineboot skip runs
 * after the KUSER fields (patch 0301, env.c's run_wineboot), as wineboot
 * runs it after create_user_shared_data (wineboot.c L1888, L1906).
 *
 * It runs on the Unix side, so it calls the Nt functions directly where
 * wineboot goes through kernelbase. Each step cites wineboot's lines. One
 * step differs: wineboot reads a known DLL's imports from a view of its
 * section (add_imports, L974-994); ours reads them from the file with
 * pread, since a view would copy the whole file into guest memory and link
 * its AOT module, for every known DLL at every boot. Those reads, and the
 * server's when it creates an image section, are a few hundred bytes each,
 * which the lazy nodes serve by block (section 8, "Lazy nodes").
 *
 * Copyright 2026 the Tempwind authors
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2.1 of the License, or (at your option) any later version.
 */
#include "config.h"

#include <stdarg.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "ntstatus.h"
#define WIN32_NO_STATUS
#include "windef.h"
#include "winnt.h"
#include "winternl.h"
#include "ddk/wdm.h"
#include "wine/unixlib.h"
#include "wine/list.h"
#include "unix_private.h"

#include "tempwind_private.h"

/* RegOpenKeyExW( HKEY_LOCAL_MACHINE, L"System\\CurrentControlSet\\Control\\
 * Session Manager\\KnownDLLs" ) (wineboot.c L1008-1009), with HKLM's root
 * \Registry\Machine (dlls/kernelbase/registry.c L56). */
static const WCHAR known_dlls_keyW[] =
    u"\\Registry\\Machine\\System\\CurrentControlSet\\Control\\Session Manager\\KnownDLLs";

/* get_machine_wow64_dir (dlls/kernelbase/file.c L80-87, system_dir L69),
 * which GetSystemWow64Directory2W returns (L2401-2406). */
static const WCHAR *get_machine_wow64_dir( WORD machine )
{
    switch (machine)
    {
    case IMAGE_FILE_MACHINE_TARGET_HOST: return u"C:\\windows\\system32";
    case IMAGE_FILE_MACHINE_I386:        return u"C:\\windows\\syswow64";
    case IMAGE_FILE_MACHINE_ARMNT:       return u"C:\\windows\\sysarm32";
    default: return NULL;
    }
}

/* get_known_dll_ntdir (wineboot.c L916-925). */
static const WCHAR *get_known_dll_ntdir( WORD machine )
{
    switch (machine)
    {
    case IMAGE_FILE_MACHINE_TARGET_HOST: return u"\\KnownDlls";
    case IMAGE_FILE_MACHINE_I386:        return u"\\KnownDlls32";
    case IMAGE_FILE_MACHINE_ARMNT:       return u"\\KnownDllsArm32";
    default: return NULL;
    }
}

/* struct known_dll and add_known_dll (wineboot.c L956-972): each name joins
 * the list once, compared without case, at its tail. */
struct known_dll
{
    struct list entry;
    WCHAR       name[64];
};

static void add_known_dll( struct list *dll_list, const WCHAR *name )
{
    struct known_dll *dll;

    LIST_FOR_EACH_ENTRY( dll, dll_list, struct known_dll, entry )
        if (!wcsicmp( name, dll->name )) return;

    if (!(dll = malloc( sizeof(*dll) ))) tw_unsupported( "known DLLs: malloc" );
    wcscpy( dll->name, name );
    list_add_tail( dll_list, &dll->entry );
}

/* ---- The imports, from the file (add_imports, wineboot.c L974-994) ---- */

/* An image's bytes at [rva, rva + len), read from the file through the
 * section table (PE/COFF, "Section Table"): an RVA below the first section
 * is in the headers, at the same file offset; a section's bytes past its raw
 * data are zeros. FALSE when a byte is outside the headers and every
 * section, where the view would have no memory, or a read comes up short. */
static BOOL read_rva( int fd, const IMAGE_SECTION_HEADER *sec, unsigned int nb_sec,
                      DWORD rva, void *buffer, DWORD len )
{
    BYTE *out = buffer;
    DWORD first = ~0u;
    unsigned int i;

    for (i = 0; i < nb_sec; i++) if (sec[i].VirtualAddress < first) first = sec[i].VirtualAddress;
    while (len)
    {
        DWORD n, off = 0, raw = 0, span = 0;
        BOOL found = FALSE;

        if (rva < first)
        {
            off = rva;
            raw = span = first - rva;
            found = TRUE;
        }
        else for (i = 0; i < nb_sec; i++)
        {
            DWORD size = sec[i].Misc.VirtualSize ? sec[i].Misc.VirtualSize : sec[i].SizeOfRawData;
            DWORD delta = rva - sec[i].VirtualAddress;

            if (rva < sec[i].VirtualAddress || delta >= size) continue;
            span = size - delta;
            raw = delta < sec[i].SizeOfRawData ? sec[i].SizeOfRawData - delta : 0;
            off = sec[i].PointerToRawData + delta;
            found = TRUE;
            break;
        }
        if (!found) return FALSE;
        n = len < span ? len : span;
        if (raw)
        {
            if (n > raw) n = raw;
            if (pread( fd, out, n, off ) != (ssize_t)n) return FALSE;
        }
        else memset( out, 0, n );
        out += n;
        rva += n;
        len -= n;
    }
    return TRUE;
}

/* Each name in the image's import directory joins the list, as add_imports
 * does from the view: RtlImageDirectoryEntryToData's import directory
 * (L981), the descriptors up to one whose Name is 0 (L983), each name's
 * bytes widened one by one, and a name of 64 characters or more skipped
 * (L985-990). A file whose headers or tables don't read adds nothing, as a
 * view that doesn't map adds nothing (L980). */
static void add_imports( struct list *dll_list, int fd )
{
    IMAGE_DOS_HEADER dos;
    union { IMAGE_NT_HEADERS64 nt64; IMAGE_NT_HEADERS32 nt32; } nt;
    const IMAGE_DATA_DIRECTORY *dir;
    IMAGE_SECTION_HEADER *sec;
    IMAGE_IMPORT_DESCRIPTOR imp;
    unsigned int nb_sec;
    DWORD count, rva;
    off_t pos;

    if (pread( fd, &dos, sizeof(dos), 0 ) != sizeof(dos) || dos.e_magic != IMAGE_DOS_SIGNATURE) return;
    if (pread( fd, &nt, sizeof(nt), dos.e_lfanew ) != sizeof(nt)) return;
    if (nt.nt64.Signature != IMAGE_NT_SIGNATURE) return;
    /* RtlImageDirectoryEntryToData (dlls/ntdll/loader.c L4567-4592): the
     * directory of either optional header, none past NumberOfRvaAndSizes or
     * at RVA 0 */
    if (nt.nt64.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC)
    {
        count = nt.nt64.OptionalHeader.NumberOfRvaAndSizes;
        dir = &nt.nt64.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
    }
    else if (nt.nt32.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC)
    {
        count = nt.nt32.OptionalHeader.NumberOfRvaAndSizes;
        dir = &nt.nt32.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
    }
    else return;
    if (IMAGE_DIRECTORY_ENTRY_IMPORT >= count || !(rva = dir->VirtualAddress)) return;

    nb_sec = nt.nt64.FileHeader.NumberOfSections;
    pos = dos.e_lfanew + offsetof( IMAGE_NT_HEADERS64, OptionalHeader ) + nt.nt64.FileHeader.SizeOfOptionalHeader;
    if (!(sec = malloc( nb_sec * sizeof(*sec) + 1 ))) tw_unsupported( "known DLLs: malloc" );
    if (pread( fd, sec, nb_sec * sizeof(*sec), pos ) != (ssize_t)(nb_sec * sizeof(*sec))) nb_sec = 0;

    for ( ; nb_sec && read_rva( fd, sec, nb_sec, rva, &imp, sizeof(imp) ) && imp.Name; rva += sizeof(imp))
    {
        unsigned char str[64];
        WCHAR name[64];
        DWORD i;

        /* the name's bytes up to its terminator, at most 64 of them */
        for (i = 0; i < ARRAY_SIZE(name); i++)
        {
            if (!read_rva( fd, sec, nb_sec, imp.Name + i, &str[i], 1 )) goto done;
            if (!str[i]) break;
            name[i] = str[i];
        }
        if (i == ARRAY_SIZE(name)) continue;
        name[i] = 0;
        add_known_dll( dll_list, name );
    }
done:
    free( sec );
}

/* ---- The sections (create_known_dll_section, wineboot.c L927-954) ---- */

/* Opens \??\<sysdir>\<name> as wineboot does (L936-943) and makes the
 * image section <name> in root (L945-951). For the native machine it then
 * adds the image's imports, from the file (L1041; above). 0 when the file
 * doesn't open or the section isn't made: the name is skipped (L1040). */
static HANDLE create_known_dll_section( const WCHAR *sysdir, HANDLE root, const WCHAR *name,
                                        struct list *dll_list, BOOL native )
{
    WCHAR buffer[MAX_PATH];
    HANDLE handle, mapping;
    OBJECT_ATTRIBUTES attr;
    UNICODE_STRING strW;
    IO_STATUS_BLOCK io;
    LARGE_INTEGER size;

    /* swprintf( buffer, MAX_PATH, L"\\??\\%s\\%s", sysdir, name ) */
    if (4 + wcslen( sysdir ) + 1 + wcslen( name ) >= MAX_PATH) return 0;
    wcscpy( buffer, u"\\??\\" );
    wcscat( buffer, sysdir );
    wcscat( buffer, u"\\" );
    wcscat( buffer, name );
    init_unicode_string( &strW, buffer );
    InitializeObjectAttributes( &attr, &strW, OBJ_CASE_INSENSITIVE, 0, NULL );

    if (NtOpenFile( &handle, GENERIC_READ | SYNCHRONIZE, &attr, &io,
                    FILE_SHARE_READ | FILE_SHARE_DELETE,
                    FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE ))
        return 0;

    init_unicode_string( &strW, name );
    InitializeObjectAttributes( &attr, &strW, OBJ_CASE_INSENSITIVE | OBJ_PERMANENT, root, NULL );
    size.QuadPart = 0;
    if (NtCreateSection( &mapping,
                         STANDARD_RIGHTS_REQUIRED | SECTION_QUERY | SECTION_MAP_READ | SECTION_MAP_EXECUTE,
                         &attr, &size, PAGE_EXECUTE_READ, SEC_IMAGE, handle ))
        mapping = 0;
    if (mapping && native)
    {
        int fd, needs_close;

        if (!server_get_unix_fd( handle, FILE_READ_DATA, &fd, &needs_close, NULL, NULL ))
        {
            add_imports( dll_list, fd );
            if (needs_close) close( fd );
        }
    }
    NtClose( handle );
    return mapping;
}

/* create_known_dlls (wineboot.c L997-1053). */
void tw_create_known_dlls( void )
{
    struct { WORD Machine; BOOL Native; } machines[ARRAY_SIZE(supported_machines) + 1] = {{ 0 }};
    struct list dlls = LIST_INIT( dlls );
    struct known_dll *dll, *next;
    HANDLE handle, root, mapping, key;
    UNICODE_STRING str, target;
    OBJECT_ATTRIBUTES attr;
    DWORD idx = 0;
    union { KEY_VALUE_FULL_INFORMATION info; BYTE buf[512]; } v;

    /* wineboot's machines, from NtQuerySystemInformationEx(
     * SystemSupportedProcessorArchitectures ) (L1879-1880): the server's
     * supported_machines, the first native, the rest WoW64, ended by a zero
     * machine (dlls/ntdll/unix/system.c L4042-4065). Read here from
     * supported_machines itself, because NtQuerySystemInformationEx first
     * runs init_logical_proc_info (L3947), which a process otherwise runs
     * only when a program asks for processor information. */
    for (unsigned int i = 0; i < supported_machines_count && i < ARRAY_SIZE(supported_machines); i++)
    {
        machines[i].Machine = supported_machines[i];
        machines[i].Native = !i;
    }

    /* no key, no \KnownDlls (L1008-1011) */
    init_unicode_string( &str, known_dlls_keyW );
    InitializeObjectAttributes( &attr, &str, OBJ_CASE_INSENSITIVE, 0, NULL );
    if (NtOpenKey( &key, KEY_ALL_ACCESS, &attr )) return;

    /* The values' data, in enumeration order (L1013-1021), through
     * RegEnumValueW with a name of 64 characters and data of 64 WCHARs
     * (L1001, L1015-1016). RegEnumValueW answers ERROR_MORE_DATA, which
     * skips the value (L1018), for a name of 64 characters or more or data
     * longer than 128 bytes (dlls/kernelbase/registry.c L2181-2185,
     * L2192-2196; a value too big for NtEnumerateValueKey's buffer is one
     * of those); any other error ends the walk (L1019). It terminates
     * string data that has room for it (L2198-2204). Data that leaves
     * wineboot's value unterminated (128 bytes with no zero, or a
     * non-string type) is undefined there; ours terminates what fits and
     * skips the rest. The data's type isn't checked, as wineboot doesn't. */
    for (;;)
    {
        ULONG len;
        WCHAR value[64];
        NTSTATUS status = NtEnumerateValueKey( key, idx++, KeyValueFullInformation, &v, sizeof(v), &len );
        ULONG data_len;

        if (status == STATUS_BUFFER_OVERFLOW) continue;
        if (status) break;
        if (v.info.NameLength / sizeof(WCHAR) >= 64) continue;
        data_len = v.info.DataLength;
        if (data_len > sizeof(value)) continue;
        memcpy( value, v.buf + v.info.DataOffset, data_len );
        if (data_len / sizeof(WCHAR) < ARRAY_SIZE(value)) value[data_len / sizeof(WCHAR)] = 0;
        else
        {
            unsigned int n = 0;
            while (n < ARRAY_SIZE(value) && value[n]) n++;
            if (n == ARRAY_SIZE(value)) continue;
        }
        add_known_dll( &dlls, value );
    }

    for (int i = 0; machines[i].Machine; i++)
    {
        WORD machine = machines[i].Native ? IMAGE_FILE_MACHINE_TARGET_HOST : machines[i].Machine;
        const WCHAR *sysdir = get_machine_wow64_dir( machine ), *ntdir = get_known_dll_ntdir( machine );

        /* L1027-1030; a machine with no directory name is skipped too */
        if (!sysdir || !ntdir) continue;
        init_unicode_string( &str, ntdir );
        InitializeObjectAttributes( &attr, &str, OBJ_PERMANENT, 0, NULL );
        if (NtCreateDirectoryObject( &root, DIRECTORY_ALL_ACCESS, &attr )) continue;

        /* KnownDllPath, a permanent link to the system directory (L1032-1036) */
        init_unicode_string( &target, sysdir );
        init_unicode_string( &str, u"KnownDllPath" );
        InitializeObjectAttributes( &attr, &str, OBJ_PERMANENT, root, NULL );
        if (!NtCreateSymbolicLinkObject( &handle, SYMBOLIC_LINK_ALL_ACCESS, &attr, &target ))
            NtClose( handle );

        /* one section per name, the names the walk appends included (L1038-1043) */
        LIST_FOR_EACH_ENTRY( dll, &dlls, struct known_dll, entry )
        {
            if (!(mapping = create_known_dll_section( sysdir, root, dll->name, &dlls, machines[i].Native ))) continue;
            NtClose( mapping );
        }
        NtClose( root );
    }

    LIST_FOR_EACH_ENTRY_SAFE( dll, next, &dlls, struct known_dll, entry )
    {
        list_remove( &dll->entry );
        free( dll );
    }
    NtClose( key );
}
